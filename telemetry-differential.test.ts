import { expect, test } from "bun:test";
import { decodeFields, varintField } from "./native-protobuf";
import {
  buildNativeGenerationEvents,
  buildNativeStartupEvents,
  encodeTelemetryEvent,
  type NativeTelemetryIdentity,
} from "./native-telemetry-events";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import {
  CLEARCUT_FLUSH_INTERVAL_MS,
  CLEARCUT_MAX_EVENTS_PER_UPLOAD,
  CLEARCUT_MAX_QUEUED_BYTES,
  CLEARCUT_MAX_QUEUED_EVENTS,
  CLEARCUT_MAX_UPLOAD_BYTES,
  CLI_LOG_SOURCE,
  METALOGGER_CHECK_INTERVAL_MS,
  METALOGGER_MAX_WINDOW_AGE_MS,
  METALOGGER_STATS_FLUSH_BYTES,
  METALOGGER_STATS_WINDOW_AGE_MS,
  NativeClearcutClient,
  NativeTelemetryMetalogger,
  UPLOAD_REPORT_LOG_SOURCE,
  UPLOAD_RESULT,
  type NativeTelemetryUploadStats,
} from "./native-telemetry-client";
import { NATIVE_TELEMETRY_PAYLOAD_FIELDS } from "./native-telemetry-schema";

const identity: NativeTelemetryIdentity = { version: "1.6.1", os: "darwin", arch: "arm64" };
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

function requestEvents(body: Uint8Array) {
  const fields = decodeFields(body)!;
  return {
    fields,
    logSource: Number(varintField(fields, 2)),
    events: fields.filter((field) => field.field === 3).map((field) => decodeFields(field.value as Uint8Array)!),
  };
}

test("event codes and payload fields match the 1.6.1 JetskiTelemetryExtension oneof", () => {
  const context = createNativeTelemetryContext({
    accountKey: "differential-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    requestId: "agent/cascade/1/trajectory/0",
    responseId: "differential-response",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    startedAt: 1_810_000_000_000,
    firstTokenAt: 1_810_000_000_100,
    endedAt: 1_810_000_000_200,
    durationMs: 200,
    firstTokenMs: 100,
    controlEvents: [
      { name: "load_code_assist_start", timeMs: 1_810_000_000_000 },
      { name: "load_code_assist_done", timeMs: 1_810_000_000_050 },
    ],
  });
  const events = [
    ...buildNativeStartupEvents(context, identity),
    ...buildNativeGenerationEvents(context, identity, {
      includeTrajectory: true,
      includeStateInitialization: true,
    }),
  ];
  for (const event of events) {
    const schema = NATIVE_TELEMETRY_PAYLOAD_FIELDS[event.eventCode + 1];
    expect(schema).toBeDefined();
    expect(schema!.eventCode).toBe(event.eventCode);
    const source = decodeFields(event.sourceExtension)!;
    expect(source.map((field) => field.field)).toEqual([
      16, 17, 18, 19, 22, 24, 25, 27, schema!.field,
    ]);
    const payload = source.filter((field) => field.field === schema!.field);
    expect(payload).toHaveLength(1);
    expect(decodeFields(payload[0]!.value as Uint8Array)).toBeDefined();
  }
  expect(events.map((event) => event.eventCode)).toEqual([5, 10, 12, 5, 11, 2, 2, 1]);
});

test("every event identifier is bound to the context or persistent installation", () => {
  const context = createNativeTelemetryContext({
    accountKey: "differential-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    requestTraceId: "33333333-3333-4333-8333-333333333333",
    responseId: "44444444-4444-4444-8444-444444444444",
    sessionId: "55555555-5555-4555-8555-555555555555",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    startedAt: 1_810_000_000_000,
    firstTokenAt: 1_810_000_000_100,
    endedAt: 1_810_000_000_200,
    durationMs: 200,
    firstTokenMs: 100,
  });
  const allowed = new Set([
    context.cascadeId,
    context.trajectoryId,
    context.stateId,
    context.requestTraceId,
    context.responseId!,
    context.installation.machineId,
    context.installation.installationId,
    context.installation.ideInstallationId,
  ]);
  const raw = Buffer.concat([
    ...buildNativeStartupEvents(context, identity).map((event) => Buffer.from(encodeTelemetryEvent(event))),
    ...buildNativeGenerationEvents(context, identity, {
      includeTrajectory: true,
      includeStateInitialization: true,
    }).map((event) => Buffer.from(encodeTelemetryEvent(event))),
  ]).toString("latin1");
  const found = raw.match(UUID_PATTERN) ?? [];
  expect(found.length).toBeGreaterThan(0);
  for (const uuid of found) expect(allowed.has(uuid)).toBe(true);
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(raw).not.toContain("MODEL_PLACEHOLDER_M532");
  expect(raw).not.toContain("s0Eia6LSN8Wz9tMP4NvqqAc");
  expect(raw).not.toContain("c43bbb89e7de48d28e4c04585484890c");
});

test("clearcut constants match the native queue, upload and metalogger contract", () => {
  expect(CLEARCUT_MAX_EVENTS_PER_UPLOAD).toBe(200);
  expect(CLEARCUT_FLUSH_INTERVAL_MS).toBe(5_000);
  expect(CLEARCUT_MAX_QUEUED_EVENTS).toBe(100_000);
  expect(CLEARCUT_MAX_QUEUED_BYTES).toBe(512 * 1024 * 1024);
  expect(CLEARCUT_MAX_UPLOAD_BYTES).toBe(120 * 1024 * 1024);
  expect(METALOGGER_CHECK_INTERVAL_MS).toBe(60_000);
  expect(METALOGGER_MAX_WINDOW_AGE_MS).toBe(3_600_000);
  expect(METALOGGER_STATS_WINDOW_AGE_MS).toBe(300_000);
  expect(METALOGGER_STATS_FLUSH_BYTES).toBe(1_048_576);
});

test("controlled retry trace preserves event bytes and records window arithmetic", async () => {
  let now = 1_810_000_000_000;
  const mainBodies: Uint8Array[] = [];
  const mainStatuses = [408, 429, 503, 200];
  const mainClient = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo: Uint8Array.of(8, 16),
    tokenProvider: () => "differential-token",
    now: () => now,
    fetcher: () => async (_url, init) => {
      mainBodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: mainStatuses.shift() ?? 200 });
    },
  });
  const event = { eventCode: 5, timestampMs: now - 1, sourceExtension: Uint8Array.of(0x32, 0x00) };
  mainClient.enqueueEvent(event);
  for (const status of [408, 429, 503]) {
    await mainClient.flush();
    expect(mainClient.size).toBe(1);
    expect(mainStatuses[0] ?? status).toBeDefined();
  }
  await mainClient.flush();
  expect(mainClient.size).toBe(0);
  expect(mainBodies).toHaveLength(4);
  const firstEventBytes = requestEvents(mainBodies[0]!).fields.find((field) => field.field === 3)!.value;
  for (const body of mainBodies) {
    const batch = requestEvents(body);
    expect(batch.logSource).toBe(CLI_LOG_SOURCE);
    expect(batch.fields.map((field) => field.field)).toEqual([1, 2, 3, 4]);
    expect(batch.events).toHaveLength(1);
    expect(batch.fields.find((field) => field.field === 3)!.value).toEqual(firstEventBytes);
  }

  const reportBodies: Uint8Array[] = [];
  const reportClient = new NativeClearcutClient({
    logSource: UPLOAD_REPORT_LOG_SOURCE,
    clientInfo: Uint8Array.of(8, 16),
    allowUnauthenticated: true,
    now: () => now,
    fetcher: () => async (_url, init) => {
      reportBodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200 });
    },
  });
  const metalogger = new NativeTelemetryMetalogger({
    clientInfo: Uint8Array.of(8, 16),
    fetcher: () => async () => new Response(null, { status: 200 }),
    now: () => now,
    reportClient,
  });
  metalogger.recordLogged(1);
  for (const body of mainBodies) {
    const stats: NativeTelemetryUploadStats = {
      uploadStartTimeMs: now,
      eventsAttempted: 1,
      httpStatus: 200,
      eventsUploaded: 1,
      eventsRemovedFromBuffer: 1,
      uploadEndTimeMs: now + 1,
      uploadPayloadSizeBytes: body.byteLength,
      httpRequestContentBytes: body.byteLength,
      uploadResult: UPLOAD_RESULT.SUCCESS,
      eventsBacklogged: 0,
    };
    metalogger.recordUpload(stats);
    now += 1;
  }
  now += METALOGGER_MAX_WINDOW_AGE_MS;
  metalogger.maybeFlush();
  await reportClient.flush();
  expect(reportBodies).toHaveLength(1);
  const reportBatch = requestEvents(reportBodies[0]!);
  expect(reportBatch.logSource).toBe(UPLOAD_REPORT_LOG_SOURCE);
  expect(reportBatch.events).toHaveLength(1);
  const source = decodeFields(reportBatch.events[0]!.find((field) => field.field === 6)!.value as Uint8Array)!;
  const window = decodeFields(source.find((field) => field.field === 10)!.value as Uint8Array)!;
  expect(Number(varintField(window, 10)! >> 32n)).toBe(Math.floor(Number(varintField(window, 13)) / 1000));
  expect(Number(varintField(window, 11))).toBe(0);
  expect(Number(varintField(window, 12))).toBe(CLI_LOG_SOURCE);
  expect(Number(varintField(window, 15))).toBe(1);
  const uploads = window.filter((field) => field.field === 16).map((field) => decodeFields(field.value as Uint8Array)!);
  expect(uploads).toHaveLength(4);
  for (const upload of uploads) {
    expect(varintField(upload, 20)).toBe(varintField(upload, 21));
  }
  metalogger.recordLogged(1);
  now += 1;
  await metalogger.stop({ final: true });
  expect(reportBodies).toHaveLength(2);
  const finalWindow = decodeFields(responseEventSource(reportBodies[1]!))!;
  expect(varintField(finalWindow, 17)).toBe(1n);
});

function responseEventSource(body: Uint8Array): Uint8Array {
  const batch = requestEvents(body);
  const source = batch.events[0]!.find((field) => field.field === 6)!.value as Uint8Array;
  const outer = decodeFields(source)!;
  return outer.find((field) => field.field === 10)!.value as Uint8Array;
}

test("timestamps in emitted events stay inside the measured execution interval", () => {
  const context = createNativeTelemetryContext({
    accountKey: "differential-account",
    startedAt: 1_000,
    firstTokenAt: 1_100,
    endedAt: 1_200,
    durationMs: 200,
    firstTokenMs: 100,
    controlEvents: [
      { name: "load_code_assist_start", timeMs: 1_000 },
      { name: "load_code_assist_done", timeMs: 1_050 },
    ],
  });
  for (const event of [
    ...buildNativeStartupEvents(context, identity),
    ...buildNativeGenerationEvents(context, identity, {
      includeTrajectory: true,
      includeStateInitialization: true,
    }),
  ]) {
    expect(event.timestampMs).toBeGreaterThanOrEqual(context.startedAt);
    expect(event.timestampMs).toBeLessThanOrEqual(context.endedAt);
  }
});
