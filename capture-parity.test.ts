import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { mock } from "node:test";
import { gunzipSync } from "node:zlib";
import { CCPA_ENDPOINT } from "./auth";
import { bytes, protobuf } from "./extension-fixture";
import { requestGzipMinimum } from "./native-config-store";
import { clearNativeControlState, type NativeControlEvent, warmNativeControlPlane, writeTrajectoryAcls } from "./native-control";
import { resolveNativeClientIdentity } from "./native-identity";
import { flushNativeTelemetry, sendNativeTelemetry, shutdownNativeTelemetry } from "./native-telemetry";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import { antigravityFetch, closeAntigravityTransport } from "./transport";
import { endpoint, post } from "./transport-fixture";

const credentials = { token: "capture-token", projectId: "capture-project" };
const authorization = `Bearer ${credentials.token}`;
const ccpa = `${CCPA_ENDPOINT}/v1internal:`;
const configUrl = "https://aicode.googleapis.com/v1alpha:fetchConfig";
const telemetryUrl = "https://play.googleapis.com/log";
const os = process.platform === "win32" ? "windows" : process.platform;
const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
const env = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of ["AGY_GZIP_REQUEST_MIN_BYTES", "AICODE_ENDPOINT_URL"]) {
    env.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(async () => {
  clearNativeControlState();
  await shutdownNativeTelemetry();
  closeAntigravityTransport();
  for (const [name, value] of env) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

interface Call {
  url: string;
  method: string;
  headers: Headers;
  http2: boolean;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

function capture(respond?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  const fetcher: FetchImpl = async (input, init) => {
    const call: Call = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      http2: !!init && "http2" in init && init.http2 === true,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      signal: init?.signal,
    };
    calls.push(call);
    return respond?.(call) ?? Response.json({});
  };
  return { calls, fetcher };
}

function expectControlHeaders(call: Call) {
  const { version, cl } = resolveNativeClientIdentity();
  expect(call.headers.get("authorization")).toBe(authorization);
  expect(call.headers.get("x-aicode-account-track")).toBe("consumer");
  expect(call.headers.get("user-agent")).toBe(
    `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}; auth_method=consumer)`,
  );
  expect(call.headers.get("content-type")).toBe(call.method === "POST" ? "application/json" : null);
  expect(call.http2).toBe(false);
}

test("warms each authenticated account once with project controls and two bodyless config GETs", async () => {
  const { calls, fetcher } = capture(({ url }) => {
    if (url === ccpa + "listExperiments") {
      return Response.json({ flags: [{ name: "gzip-request-min-bytes", intValue: "1024" }] });
    }
    return undefined;
  });
  const events: NativeControlEvent[] = [];
  const joined: NativeControlEvent[] = [];
  // The fixture clock advances once per outbound request.
  const clock = spyOn(Date, "now").mockImplementation(() => calls.length);
  try {
    await Promise.all([
      warmNativeControlPlane(credentials, fetcher, (event) => events.push(event)),
      warmNativeControlPlane(credentials, fetcher, (event) => joined.push(event)),
    ]);
  } finally {
    clock.mockRestore();
  }

  const project = { project: credentials.projectId };
  expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", ccpa + "loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }],
    ["POST", ccpa + "fetchAdminControls", project],
    ["POST", ccpa + "fetchUserInfo", project],
    ["POST", ccpa + "retrieveUserQuotaSummary", project],
    ["POST", ccpa + "listExperiments", project],
    ["GET", configUrl, undefined],
    ["GET", configUrl, undefined],
  ]);
  expect(events).toEqual([
    "load_code_assist", "fetch_admin_controls", "fetch_user_info", "retrieve_user_quota_summary",
    "list_experiments", "fetch_config", "fetch_config",
  ].flatMap((name, i) => [
    { name: `${name}_start`, timeMs: i },
    { name: `${name}_done`, timeMs: i + 1 },
  ]));
  expect(joined).toEqual([]);
  for (const call of calls) expectControlHeaders(call);
  let configRequests = 0;
  const other = capture(({ url }) => {
    if (url !== configUrl) return undefined;
    const intValue = ++configRequests === 1 ? "4096" : "2048";
    return Response.json({
      experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue }] },
    });
  });
  await warmNativeControlPlane({ ...credentials, token: "other" }, other.fetcher);
  expect(requestGzipMinimum([["authorization", "Bearer other"]])).toBe("4096");
  expect(requestGzipMinimum([["Authorization", authorization]])).toBe("1024");
  expect(requestGzipMinimum([["authorization", "Bearer unrelated"]])).toBe("");
  expect(requestGzipMinimum([])).toBe("");
});

test("writes one ACL per endpoint and trajectory, sharing overlapping writes", async () => {
  const pending = Promise.withResolvers<Response>();
  const { calls, fetcher } = capture(({ body }) => {
    if (body && typeof body === "object" && "trajectoryId" in body && body.trajectoryId === "first") {
      return pending.promise;
    }
    return undefined;
  });
  await warmNativeControlPlane(credentials, fetcher);
  calls.length = 0;
  const caller = capture();
  const custom = "https://other.invalid/ccpa";
  const first = writeTrajectoryAcls(credentials, "first");
  let acknowledged = false;
  const duplicate = writeTrajectoryAcls(credentials, "first", CCPA_ENDPOINT + "///", caller.fetcher).then(() => acknowledged);
  const other = writeTrajectoryAcls(credentials, "first", custom + "///", caller.fetcher);
  await writeTrajectoryAcls(credentials, "second");
  acknowledged = true;
  pending.resolve(Response.json({}));
  await Promise.all([first, other]);
  expect(await duplicate).toBe(true);
  await writeTrajectoryAcls(credentials, "first");
  await writeTrajectoryAcls(credentials, "first", custom);
  expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", ccpa + "writeTrajectoryAcls", { trajectoryId: "first" }],
    ["POST", ccpa + "writeTrajectoryAcls", { trajectoryId: "second" }],
  ]);
  expect(caller.calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", custom + "/v1internal:writeTrajectoryAcls", { trajectoryId: "first" }],
  ]);
  for (const call of [...calls, ...caller.calls]) expectControlHeaders(call);
});

test("queues dynamic startup telemetry and sends it inside a Clearcut envelope", async () => {
  const discovery = capture(({ url }) => {
    if (url === ccpa + "loadCodeAssist") return Response.json({ paidTier: { id: "g1-pro-tier" }, currentTier: { id: "current-tier" } });
    if (url === ccpa + "fetchUserInfo") return Response.json({ regionCode: "KR" });
    return undefined;
  });
  await warmNativeControlPlane(credentials, discovery.fetcher);
  const { calls, fetcher } = capture(() => new Response(null, { status: 200 }));
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    startedAt: Date.now() - 200,
    endedAt: Date.now(),
    durationMs: 200,
    controlEvents: [
      { name: "load_code_assist_start", timeMs: Date.now() - 200 },
      { name: "load_code_assist_done", timeMs: Date.now() - 150 },
      { name: "fetch_config_start", timeMs: Date.now() - 100 },
      { name: "fetch_config_done", timeMs: Date.now() - 20 },
    ],
  });
  await sendNativeTelemetry(credentials.token, "startup", fetcher, context);
  expect(calls).toHaveLength(0);

  await flushNativeTelemetry();
  expect(calls).toHaveLength(1);
  const main = calls[0]!;
  expect(main.url).toBe(telemetryUrl);
  expect(main.method).toBe("POST");
  expect(main.http2).toBe(true);
  expect(main.headers.get("user-agent")).toBe("Go-http-client/2.0");
  expect(main.headers.get("content-type")).toBe("application/octet-stream");
  expect(main.headers.has("x-aicode-account-track")).toBe(false);
  expect(main.headers.get("authorization")).toBe(authorization);

  const body = bytes(main.body);
  const batch = protobuf(body);
  expect(batch.one(2)).toBe(2747n);
  const client = protobuf(batch.one(1));
  expect(client.one(1)).toBe(16n);
  const info = protobuf(client.one(3));
  const { version } = resolveNativeClientIdentity();
  expect(info.text(3)).toBe(os);
  expect(info.text(6)).toBe(version);
  expect(info.text(10)).toBe("antigravity-cli");
  const events = batch.all(3).map(protobuf);
  expect(events).toHaveLength(1);
  expect(Math.abs(Date.now() - Number(batch.one(4)))).toBeLessThan(5_000);
  const raw = Buffer.from(body).toString("latin1");
  expect(raw).toContain("startup_completed");
  expect(raw).toContain("project_resolved_ms");
  expect(raw).toContain(context.installation.machineId);
  expect(raw).not.toContain("load_code_assist_done");
  expect(raw).not.toContain("fetch_config_done");
  expect(raw).not.toContain("LS_BINARY_STARTUP");
  expect(raw).not.toContain("00000000-0000-4000-8000-");

  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(2);
  const reportCall = calls[1]!;
  expect(reportCall.headers.has("authorization")).toBe(false);
  const summary = protobuf(reportCall.body);
  expect(summary.one(2)).toBe(2992n);
  expect(summary.one(1)).toEqual(Uint8Array.of(8, 16));
  const reportEvent = protobuf(summary.one(3));
  expect(reportEvent.all(11)).toHaveLength(0);
  expect(reportEvent.tags).toEqual([1, 6]);
  const reportSource = protobuf(reportEvent.one(6));
  const upload = protobuf(reportSource.one(10));
  expect(upload.one(12)).toBe(2747n);
  expect(upload.one(15)).toBe(1n);
  expect(upload.one(17)).toBe(1n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(11)).toBe(1n);
  expect(stats.one(12)).toBe(200n);
  expect(stats.one(13)).toBe(1n);
  expect(stats.one(18)).toBe(1n);
  expect(stats.one(20)).toBe(BigInt(body.length));
  expect(stats.one(21)).toBe(BigInt(body.length));
  expect(stats.one(22)).toBe(1n);
});

test("builds generation telemetry from the actual execution context", async () => {
  const discovery = capture(({ url }) => {
    if (url === ccpa + "loadCodeAssist") return Response.json({ paidTier: { id: "g1-pro-tier" } });
    if (url === ccpa + "fetchUserInfo") return Response.json({ regionCode: "KR" });
    return undefined;
  });
  await warmNativeControlPlane(credentials, discovery.fetcher);
  const { calls, fetcher } = capture(() => new Response(null, { status: 200 }));
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "44444444-4444-4444-8444-444444444444",
    trajectoryId: "55555555-5555-4555-8555-555555555555",
    requestTraceId: "66666666-6666-4666-8666-666666666666",
    requestId: "agent/cascade/1/trajectory/1",
    responseId: "live-response-id",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    modelEnumNumber: 1537,
    tier: "live-tier",
    region: "US",
    startedAt: Date.now() - 321,
    firstTokenAt: Date.now() - 198,
    endedAt: Date.now(),
    durationMs: 321,
    firstTokenMs: 123,
    inputTokens: 12,
    outputTokens: 34,
    stopReason: "stop",
  });
  await sendNativeTelemetry(credentials.token, "generation", fetcher, context);
  expect(calls).toHaveLength(0);
  await flushNativeTelemetry();
  expect(calls).toHaveLength(1);
  const body = bytes(calls[0]?.body);
  const batch = protobuf(body);
  expect(batch.one(2)).toBe(2747n);
  expect(batch.all(3)).toHaveLength(7);
  const raw = Buffer.from(body).toString("latin1");
  expect(raw).toContain(context.cascadeId);
  expect(raw).toContain(context.trajectoryId);
  expect(raw).toContain(context.requestTraceId);
  expect(raw).toContain("live-response-id");
  expect(raw).toContain("gemini-test-high");
  expect(raw).toContain("MODEL_TEST");
  expect(raw).toContain("live-tier");
  expect(raw).not.toContain("MODEL_PLACEHOLDER_M532");
  expect(raw).not.toContain("s0Eia6LSN8Wz9tMP4NvqqAc");
  expect(raw).not.toContain("c43bbb89e7de48d28e4c04585484890c");
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(raw).not.toContain("post_invocation");
  await shutdownNativeTelemetry();
});

test("scopes trajectory initialization per account across token refresh and account switch", async () => {
  const noop = capture().fetcher;
  await warmNativeControlPlane(credentials, noop);
  const { calls, fetcher } = capture(() => new Response(null, { status: 200 }));
  const now = Date.now();
  const context = (accountKey: string, trajectoryId: string) => createNativeTelemetryContext({
    accountKey, trajectoryId, startedAt: now - 50, endedAt: now, durationMs: 50, outcome: "success",
  });
  const eventCodes = (call: Call | undefined) => {
    const batch = protobuf(bytes(call?.body));
    expect(batch.one(2)).toBe(2747n);
    return batch.all(3).map((event) => Number(protobuf(event).one(11)));
  };
  await sendNativeTelemetry(credentials.token, "generation", fetcher, context("account-a", "trajectory-a"));
  await flushNativeTelemetry();
  expect(eventCodes(calls[0])).toEqual(expect.arrayContaining([10, 12]));

  const afterFirst = calls.length;
  const refreshed = { token: "refreshed-capture-token", projectId: credentials.projectId };
  await warmNativeControlPlane(refreshed, noop);
  await sendNativeTelemetry(refreshed.token, "generation", fetcher, context("account-a", "trajectory-a"));
  await flushNativeTelemetry();
  const refreshedCodes = eventCodes(calls[afterFirst]);
  expect(refreshedCodes).not.toContain(10);
  expect(refreshedCodes).not.toContain(12);
  expect(refreshedCodes).toContain(11);

  const afterRefresh = calls.length;
  const sibling = { token: "sibling-capture-token", projectId: credentials.projectId };
  await warmNativeControlPlane(sibling, noop);
  await sendNativeTelemetry(sibling.token, "generation", fetcher, context("account-b", "trajectory-b"));
  await flushNativeTelemetry();
  const siblingCodes = eventCodes(calls[afterRefresh]);
  expect(siblingCodes).toEqual(expect.arrayContaining([10, 12]));
  await shutdownNativeTelemetry();
});

test("batches queued startup and generation events into one upload and reports window counts", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const { calls, fetcher } = capture(() => new Response(null, { status: 200 }));
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    startedAt: Date.now() - 10,
    endedAt: Date.now(),
    durationMs: 10,
    firstTokenMs: 5,
    controlEvents: [{ name: "load_code_assist_done", timeMs: Date.now() }],
  });
  await sendNativeTelemetry(credentials.token, "startup", fetcher, context);
  await sendNativeTelemetry(credentials.token, "generation", fetcher, context);
  expect(calls).toHaveLength(0);
  await flushNativeTelemetry();
  expect(calls).toHaveLength(1);
  const body = bytes(calls[0]?.body);
  const batch = protobuf(body);
  expect(batch.all(3)).toHaveLength(8);
  expect(Buffer.from(body).toString("latin1")).toContain("startup_completed");
  expect(Buffer.from(body).toString("latin1")).toContain("time_to_first_token");
  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(2);
  const report = protobuf(calls[1]?.body);
  const upload = protobuf(protobuf(protobuf(report.one(3)).one(6)).one(10));
  expect(upload.one(15)).toBe(8n);
  expect(upload.one(17)).toBe(1n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(11)).toBe(8n);
  expect(stats.one(20)).toBe(BigInt(body.byteLength));
  expect(stats.one(21)).toBe(BigInt(body.byteLength));
  expect(stats.one(22)).toBe(1n);
});

test("treats only HTTP 200 as a completed telemetry upload", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const { calls, fetcher } = capture(({ headers }) =>
    headers.has("authorization") ? new Response(null, { status: 204 }) : new Response(null, { status: 200 }));
  await sendNativeTelemetry(credentials.token, "startup", fetcher);
  await flushNativeTelemetry();
  expect(calls).toHaveLength(1);
  expect(protobuf(bytes(calls[0]?.body)).one(2)).toBe(2747n);
  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(2);
  const report = protobuf(calls[1]?.body);
  const upload = protobuf(protobuf(protobuf(report.one(3)).one(6)).one(10));
  expect(upload.one(15)).toBe(1n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(12)).toBe(204n);
  expect(stats.one(15)).toBe(1n);
  expect(stats.one(22)).toBe(100n);
  expect(stats.all(13)).toHaveLength(0);
});

test("retains retryable failures and records upload stats in the next window", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  let mainAttempts = 0;
  const { calls, fetcher } = capture(({ headers }) => {
    if (!headers.has("authorization")) return new Response(null, { status: 200 });
    mainAttempts++;
    return new Response(null, { status: mainAttempts === 1 ? 503 : 200 });
  });
  await sendNativeTelemetry(credentials.token, "startup", fetcher);
  await flushNativeTelemetry();
  expect(calls).toHaveLength(1);
  await flushNativeTelemetry();
  expect(calls).toHaveLength(2);
  expect(calls.map(({ body }) => protobuf(body).one(2))).toEqual([2747n, 2747n]);
  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(3);
  expect(protobuf(calls[2]?.body).one(2)).toBe(2992n);
  const upload = protobuf(protobuf(protobuf(protobuf(calls[2]?.body).one(3)).one(6)).one(10));
  expect(upload.one(15)).toBe(1n);
  expect(upload.all(16)).toHaveLength(2);
  const first = protobuf(upload.all(16)[0]!);
  expect(first.one(12)).toBe(503n);
  expect(first.one(22)).toBe(10n);
  expect(first.one(23)).toBe(1n);
  const second = protobuf(upload.all(16)[1]!);
  expect(second.one(12)).toBe(200n);
  expect(second.one(22)).toBe(1n);
});

test("replacing an expired runtime drops its queued telemetry", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const old = capture(() => new Response(null, { status: 200 }));
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    await sendNativeTelemetry(token, "startup");
    mock.timers.tick(100);
    const replacement = capture(() => new Response(null, { status: 200 }));
    await warmNativeControlPlane({ token }, replacement.fetcher);
    await sendNativeTelemetry(token, "startup");
    await flushNativeTelemetry();
    expect(old.calls).toHaveLength(0);
    expect(replacement.calls).toHaveLength(1);
    expect(protobuf(replacement.calls[0]!.body).one(2)).toBe(2747n);
    await shutdownNativeTelemetry();
  } finally {
    mock.timers.reset();
  }
});

test("re-emits trajectory initialization after an expired runtime drops queued telemetry", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const old = capture(() => new Response(null, { status: 200 }));
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    const now = Date.now();
    const context = createNativeTelemetryContext({
      accountKey: "expiry-trajectory-account",
      trajectoryId: "99999999-9999-4999-8999-999999999999",
      startedAt: now - 20,
      endedAt: now,
      durationMs: 20,
      outcome: "success",
    });
    await sendNativeTelemetry(token, "generation", old.fetcher, context);
    mock.timers.tick(100);
    const replacement = capture(() => new Response(null, { status: 200 }));
    await warmNativeControlPlane({ token }, replacement.fetcher);
    await sendNativeTelemetry(token, "generation", replacement.fetcher, context);
    await flushNativeTelemetry();
    expect(old.calls).toHaveLength(0);
    const batch = protobuf(replacement.calls[0]!.body);
    expect(batch.one(2)).toBe(2747n);
    const codes = batch.all(3).map((event) => Number(protobuf(event).one(11)));
    expect(codes).toEqual(expect.arrayContaining([10, 12, 11, 2, 1]));
  } finally {
    mock.timers.reset();
  }
});

test("keeps queued telemetry batches on their originating caller transport", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const first = capture(() => new Response(null, { status: 200 }));
  const second = capture(() => new Response(null, { status: 200 }));
  const now = Date.now();
  await sendNativeTelemetry(credentials.token, "startup", first.fetcher, createNativeTelemetryContext({
    accountKey: "transport-account",
    startedAt: now - 10,
    endedAt: now,
    durationMs: 10,
    outcome: "success",
  }));
  await sendNativeTelemetry(credentials.token, "generation", second.fetcher, createNativeTelemetryContext({
    accountKey: "transport-account",
    trajectoryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    startedAt: now - 10,
    endedAt: now,
    durationMs: 10,
    outcome: "success",
  }));
  await flushNativeTelemetry();
  expect(first.calls).toHaveLength(1);
  expect(second.calls).toHaveLength(0);
  await flushNativeTelemetry();
  expect(second.calls).toHaveLength(1);
  await shutdownNativeTelemetry();
});

test("expiry aborts an in-flight telemetry upload without sending a final report", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const started = Promise.withResolvers<void>();
    const { calls, fetcher } = capture(({ url, signal }) => {
      if (url !== telemetryUrl) return undefined;
      started.resolve();
      const pending = Promise.withResolvers<Response>();
      signal?.addEventListener("abort", () => pending.reject(new DOMException("aborted", "AbortError")), { once: true });
      return pending.promise;
    });
    await warmNativeControlPlane({ ...credentials, expiresAt: Date.now() + 100 }, fetcher);
    calls.length = 0;
    await sendNativeTelemetry(credentials.token, "startup", fetcher);
    const flushing = flushNativeTelemetry();
    await started.promise;
    expect(calls).toHaveLength(1);
    mock.timers.tick(100);
    await flushing;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(true);
  } finally {
    mock.timers.reset();
  }
});

test("keeps delivered trajectory initialization across expiry and separates project identity", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const old = capture(() => new Response(null, { status: 200 }));
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    const now = Date.now();
    const context = createNativeTelemetryContext({
      accountKey: "delivered-account",
      projectId: "project-a",
      trajectoryId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      startedAt: now - 10,
      endedAt: now,
      durationMs: 10,
      outcome: "success",
    });
    await sendNativeTelemetry(token, "generation", old.fetcher, context);
    await flushNativeTelemetry();
    expect(protobuf(old.calls[0]!.body).all(3).map((event) => Number(protobuf(event).one(11))))
      .toEqual(expect.arrayContaining([10, 12]));
    mock.timers.tick(100);
    const replacement = capture(() => new Response(null, { status: 200 }));
    await warmNativeControlPlane({ token }, replacement.fetcher);
    await sendNativeTelemetry(token, "generation", replacement.fetcher, context);
    await flushNativeTelemetry();
    const repeated = protobuf(replacement.calls[0]!.body).all(3).map((event) => Number(protobuf(event).one(11)));
    expect(repeated).not.toContain(10);
    expect(repeated).not.toContain(12);
    await sendNativeTelemetry(token, "generation", replacement.fetcher, { ...context, projectId: "project-b" });
    await flushNativeTelemetry();
    const otherProject = protobuf(replacement.calls[1]!.body).all(3)
      .map((event) => Number(protobuf(event).one(11)));
    expect(otherProject).toEqual(expect.arrayContaining([10, 12]));
  } finally {
    mock.timers.reset();
  }
});

test("re-emits pending initialization when the original runtime expires after replacement starts", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const old = capture(() => new Response(null, { status: 200 }));
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    const now = Date.now();
    const context = createNativeTelemetryContext({
      accountKey: "overlap-account",
      projectId: "overlap-project",
      trajectoryId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      startedAt: now - 10,
      endedAt: now,
      durationMs: 10,
      outcome: "success",
    });
    await sendNativeTelemetry(token, "generation", old.fetcher, context);
    const refreshedToken = `${token}-refreshed`;
    const replacement = capture(() => new Response(null, { status: 200 }));
    await warmNativeControlPlane({ token: refreshedToken }, replacement.fetcher);
    await sendNativeTelemetry(refreshedToken, "generation", replacement.fetcher, context);
    mock.timers.tick(100);
    await flushNativeTelemetry();
    expect(old.calls).toHaveLength(0);
    const codes = protobuf(replacement.calls[0]!.body).all(3).map((event) => Number(protobuf(event).one(11)));
    expect(codes).toEqual(expect.arrayContaining([10, 12, 11, 2, 1]));
    expect(codes.filter((code) => code === 10)).toHaveLength(1);
    expect(codes.filter((code) => code === 12)).toHaveLength(1);
  } finally {
    mock.timers.reset();
  }
});

test("does not duplicate trajectory initialization across overlapping account tokens", async () => {
  const noop = capture().fetcher;
  await warmNativeControlPlane(credentials, noop);
  const refreshed = { token: `${credentials.token}-overlap`, projectId: credentials.projectId };
  await warmNativeControlPlane(refreshed, noop);
  const old = capture(() => new Response(null, { status: 200 }));
  const replacement = capture(() => new Response(null, { status: 200 }));
  const now = Date.now();
  const context = createNativeTelemetryContext({
    accountKey: "overlap-live-account",
    projectId: "overlap-live-project",
    trajectoryId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    startedAt: now - 10,
    endedAt: now,
    durationMs: 10,
    outcome: "success",
  });
  await sendNativeTelemetry(credentials.token, "generation", old.fetcher, context);
  await sendNativeTelemetry(refreshed.token, "generation", replacement.fetcher, context);
  await flushNativeTelemetry();
  const codes = [...old.calls, ...replacement.calls].flatMap((call) =>
    protobuf(call.body).all(3).map((event) => Number(protobuf(event).one(11))));
  expect(codes.filter((code) => code === 10)).toHaveLength(1);
  expect(codes.filter((code) => code === 12)).toHaveLength(1);
  await shutdownNativeTelemetry();
});

test("delivers split trajectory and state initialization events independently across expiry", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const old = capture(() => new Response(null, { status: 200 }));
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    const now = Date.now();
    const base = {
      accountKey: "split-initialization-account",
      projectId: "split-initialization-project",
      startedAt: now - 10,
      endedAt: now,
      durationMs: 10,
      outcome: "success" as const,
    };
    for (let index = 0; index < 199; index++) {
      await sendNativeTelemetry(token, "startup", old.fetcher, createNativeTelemetryContext(base));
    }
    const context = createNativeTelemetryContext({
      ...base,
      trajectoryId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      firstTokenMs: 5,
      firstTokenAt: now - 5,
    });
    await sendNativeTelemetry(token, "generation", old.fetcher, context);
    await flushNativeTelemetry();
    expect(old.calls).toHaveLength(1);
    const firstCodes = protobuf(old.calls[0]!.body).all(3)
      .map((event) => Number(protobuf(event).one(11)));
    expect(firstCodes).toHaveLength(200);
    expect(firstCodes).toContain(10);
    expect(firstCodes).not.toContain(12);
    mock.timers.tick(100);
    const replacement = capture(() => new Response(null, { status: 200 }));
    const refreshedToken = `${token}-split-refreshed`;
    await warmNativeControlPlane(
      { token: refreshedToken, projectId: credentials.projectId },
      capture().fetcher,
    );
    await sendNativeTelemetry(refreshedToken, "generation", replacement.fetcher, context);
    await flushNativeTelemetry();
    expect(replacement.calls).toHaveLength(1);
    const replacementCodes = protobuf(replacement.calls[0]!.body).all(3)
      .map((event) => Number(protobuf(event).one(11)));
    expect(replacementCodes).toContain(12);
    expect(replacementCodes).not.toContain(10);
  } finally {
    mock.timers.reset();
  }
});

test("retries control warmup after identity resolution failure clears the rejected promise", async () => {
  const previous = process.env.PI_AGY_PATH;
  const token = "identity-retry-token";
  process.env.PI_AGY_PATH = "/definitely-missing-agy";
  let failed = false;
  try {
    await warmNativeControlPlane({ token, projectId: "identity-project" }, capture().fetcher);
  } catch {
    failed = true;
  } finally {
    if (previous === undefined) delete process.env.PI_AGY_PATH;
    else process.env.PI_AGY_PATH = previous;
  }
  expect(failed).toBe(true);
  const { calls, fetcher } = capture(({ url }) => {
    if (url.endsWith(":fetchConfig")) return Response.json({ experimentConfig: { experimentFlags: [] } });
    return Response.json({});
  });
  await warmNativeControlPlane({ token, projectId: "identity-project" }, fetcher);
  expect(calls.length).toBeGreaterThan(0);
});

test("drops a telemetry 401 without replaying the fixed production token", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const telemetryCalls: Call[] = [];
  const fetcher: FetchImpl = async (input, init) => {
    const call: Call = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      http2: !!init && "http2" in init && init.http2 === true,
      body: init?.body,
      signal: init?.signal,
    };
    telemetryCalls.push(call);
    return new Response(null, { status: 401 });
  };
  await sendNativeTelemetry(credentials.token, "startup", fetcher);
  await flushNativeTelemetry();
  expect(telemetryCalls).toHaveLength(1);
  expect(telemetryCalls[0]?.headers.get("authorization")).toBe(authorization);
  await flushNativeTelemetry();
  expect(telemetryCalls).toHaveLength(1);
  await shutdownNativeTelemetry();
});

test("shutdown flushes queued events once and records the final upload in the final window", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const { calls, fetcher } = capture(() => new Response(null, { status: 200 }));
  await sendNativeTelemetry(credentials.token, "generation", fetcher, createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "77777777-7777-4777-8777-777777777777",
    trajectoryId: "88888888-8888-4888-8888-888888888888",
    requestId: "agent/cascade/1/trajectory/0",
    responseId: "final-response",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    startedAt: Date.now() - 50,
    firstTokenAt: Date.now() - 20,
    endedAt: Date.now(),
    durationMs: 50,
    firstTokenMs: 20,
  }));
  expect(calls).toHaveLength(0);
  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(2);
  expect(calls.map(({ headers }) => headers.get("authorization"))).toEqual([authorization, null]);
  const mainBody = bytes(calls[0]?.body);
  const main = protobuf(mainBody);
  expect(main.one(2)).toBe(2747n);
  expect(main.all(3)).toHaveLength(7);
  const report = protobuf(calls[1]?.body);
  expect(report.one(2)).toBe(2992n);
  const upload = protobuf(protobuf(protobuf(report.one(3)).one(6)).one(10));
  expect(upload.one(15)).toBe(7n);
  expect(upload.one(17)).toBe(1n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(11)).toBe(7n);
  expect(stats.one(13)).toBe(7n);
  expect(stats.one(20)).toBe(BigInt(mainBody.byteLength));
  expect(stats.one(21)).toBe(BigInt(mainBody.byteLength));
  expect(stats.one(24)).toBe(1n);
});

test("clearing a pending warmup prevents further controls and stale gzip settings", async () => {
  const { calls, fetcher } = capture(({ url }) => {
    if (url !== configUrl) return undefined;
    clearNativeControlState();
    return Response.json({ experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue: "2048" }] } });
  });
  const events: string[] = [];
  await warmNativeControlPlane(credentials, fetcher, ({ name }) => events.push(name));
  expect(events.filter((name) => name.startsWith("fetch_config_"))).toEqual(["fetch_config_start", "fetch_config_done"]);
  expect(calls.filter(({ url }) => url === configUrl)).toHaveLength(1);
  expect(calls.at(-1)?.signal?.aborted).toBe(true);
  expect(requestGzipMinimum([["authorization", authorization]])).toBe("");
});

test("shutdown aborts an in-flight telemetry upload without a final report", async () => {
  const started = Promise.withResolvers<void>();
  const { calls, fetcher } = capture(({ url, signal }) => {
    if (url !== telemetryUrl) return undefined;
    started.resolve();
    const pending = Promise.withResolvers<Response>();
    signal?.addEventListener("abort", () => pending.reject(new DOMException("aborted", "AbortError")), { once: true });
    return pending.promise;
  });
  await warmNativeControlPlane(credentials, fetcher);
  calls.length = 0;
  await sendNativeTelemetry(credentials.token, "startup", fetcher);
  const flushing = flushNativeTelemetry();
  await started.promise;
  expect(calls).toHaveLength(1);
  clearNativeControlState();
  await flushing;
  expect(calls).toHaveLength(1);
  expect(calls[0]?.signal?.aborted).toBe(true);
  await shutdownNativeTelemetry();
  expect(calls).toHaveLength(1);
});

test("applies the second fetchConfig gzip threshold to authenticated generation bodies", async () => {
  let configRequests = 0;
  const { fetcher } = capture(({ url }) => {
    if (url !== configUrl || ++configRequests !== 2) return undefined;
    return Response.json({ experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue: "1024" }] } });
  });
  await warmNativeControlPlane(credentials, fetcher);
  const observed = Promise.withResolvers<{ encoding: string | undefined; body: Buffer }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({ encoding: request.headers["content-encoding"], body: Buffer.concat(chunks) });
      response.end("ok");
    });
  });
  const body = JSON.stringify({ text: "capture-parity ".repeat(200) });
  const response = await antigravityFetch(target.url, post({
    body,
    headers: { Authorization: authorization, "Content-Type": "application/json" },
  }));
  expect(await response.text()).toBe("ok");
  const received = await observed.promise;
  expect(received.encoding).toBe("gzip");
  expect(gunzipSync(received.body).toString()).toBe(body);
});
