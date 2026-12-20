import { afterEach, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";

import { mock } from "node:test";
import { decodeFields, varintField } from "./native-protobuf";
import {
  CLI_LOG_SOURCE,
  NativeClearcutClient,
  NativeTelemetryMetalogger,
  UPLOAD_REPORT_LOG_SOURCE,
  UPLOAD_RESULT,
  buildLogRequest,
  encodeUploadReportEvent,
  generateLoggerId,
  type NativeTelemetryUploadStats,
} from "./native-telemetry-client";
import { encodeTelemetryEvent, type NativeTelemetryEvent } from "./native-telemetry-events";

const clientInfo = Uint8Array.of(8, 16);

afterEach(() => {
  mock.timers.reset();
});

function event(index: number): NativeTelemetryEvent {
  return {
    eventCode: 5,
    timestampMs: 1_810_000_000_000 + index,
    sourceExtension: Uint8Array.of(0xc2, 0x01, 0x00),
  };
}

function logRequestEvents(body: Uint8Array) {
  const fields = decodeFields(body)!;
  return {
    fields,
    logSource: Number(varintField(fields, 2)),
    events: fields.filter((field) => field.field === 3).map((field) => decodeFields(field.value as Uint8Array)!),
  };
}

function reportWindow(body: Uint8Array) {
  const batch = logRequestEvents(body);
  const eventFields = batch.events[0]!;
  const source = decodeFields(eventFields.find((field) => field.field === 6)!.value as Uint8Array)!;
  const windowBytes = source.find((field) => field.field === 10)!.value as Uint8Array;
  return { batch, source, window: decodeFields(windowBytes)! };
}

function uploadStats(overrides: Partial<NativeTelemetryUploadStats> = {}): NativeTelemetryUploadStats {
  return {
    uploadStartTimeMs: 1_000,
    eventsAttempted: 2,
    httpStatus: 200,
    eventsUploaded: 2,
    eventsRemovedFromBuffer: 2,
    uploadEndTimeMs: 1_010,
    uploadPayloadSizeBytes: 100,
    httpRequestContentBytes: 100,
    uploadResult: UPLOAD_RESULT.SUCCESS,
    eventsBacklogged: 0,
    ...overrides,
  };
}

test("queues events in FIFO order and caps each upload at 200 events", async () => {
  const bodies: Uint8Array[] = [];
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async (_url, init) => {
      bodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200 });
    },
  });
  for (let index = 0; index < 205; index++) expect(client.enqueueEvent(event(index))).toBe(true);
  expect(client.size).toBe(205);
  await client.flush();
  expect(bodies).toHaveLength(1);
  expect(logRequestEvents(bodies[0]!).events).toHaveLength(200);
  expect(Number(varintField(logRequestEvents(bodies[0]!).events[0]!, 1))).toBe(1_810_000_000_000);
  await client.flush();
  expect(bodies).toHaveLength(2);
  const second = logRequestEvents(bodies[1]!).events;
  expect(second).toHaveLength(5);
  expect(Number(varintField(second[4]!, 1))).toBe(1_810_000_000_204);
  expect(client.size).toBe(0);
  await client.stop();
});

test("drops new events at the queue event and byte caps", async () => {
  let dropped = 0;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    fetcher: () => async () => new Response(null, { status: 200 }),
    tokenProvider: () => "token",
    maxQueuedEvents: 2,
    onEventsDropped: (count) => { dropped += count; },
  });
  expect(client.enqueueEvent(event(1))).toBe(true);
  expect(client.enqueueEvent(event(2))).toBe(true);
  expect(client.enqueueEvent(event(3))).toBe(false);
  expect(dropped).toBe(1);
  expect(client.size).toBe(2);

  const one = encodeTelemetryEvent(event(1));
  const bytesClient = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    fetcher: () => async () => new Response(null, { status: 200 }),
    tokenProvider: () => "token",
    maxQueuedBytes: one.byteLength,
  });
  expect(bytesClient.enqueueEvent(event(1))).toBe(true);
  expect(bytesClient.enqueueEvent(event(2))).toBe(false);
  expect(bytesClient.bytes).toBe(one.byteLength);
  client.drop();
  bytesClient.drop();
});

test("always includes the first event even when it exceeds the upload size cap", async () => {
  const bodies: Uint8Array[] = [];
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    maxUploadBytes: 1,
    fetcher: () => async (_url, init) => {
      bodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200 });
    },
  });
  client.enqueueEvent(event(1));
  client.enqueueEvent(event(2));
  await client.flush();
  expect(bodies).toHaveLength(1);
  expect(logRequestEvents(bodies[0]!).events).toHaveLength(1);
  await client.flush();
  expect(logRequestEvents(bodies[1]!).events).toHaveLength(1);
  await client.stop();
});

test("flushes on the 5 second Clearcut loop", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async () => {
      calls++;
      started.resolve();
      return new Response(null, { status: 200 });
    },
  });
  client.enqueueEvent(event(1));
  expect(client.size).toBe(1);
  mock.timers.tick(4_999);
  expect(calls).toBe(0);
  mock.timers.tick(1);
  await started.promise;
  await client.stop({ final: false });
  expect(calls).toBe(1);
  expect(client.size).toBe(0);
});

test("aborts an in-flight upload when dropped", async () => {
  const started = Promise.withResolvers<void>();
  let aborted = false;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async (_url, init) => {
      started.resolve();
      const pending = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        pending.reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
      return pending.promise;
    },
  });
  client.enqueueEvent(event(1));
  const flushing = client.flush();
  await started.promise;
  client.drop();
  await flushing;
  expect(aborted).toBe(true);
  expect(client.size).toBe(0);
});

test("bounds final flush when the upload hangs", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  let aborted = false;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    finalFlushTimeoutMs: 25,
    fetcher: () => async (_url, init) => {
      started.resolve();
      const pending = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        pending.reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
      return pending.promise;
    },
  });
  client.enqueueEvent(event(1));
  const stopping = client.stop({ final: true });
  await started.promise;
  mock.timers.tick(25);
  await stopping;
  expect(aborted).toBe(true);
  expect(client.size).toBe(0);
});

test("bounds final flush even when the upload ignores abort", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    finalFlushTimeoutMs: 25,
    fetcher: () => async () => {
      started.resolve();
      return new Promise<Response>(() => undefined);
    },
  });
  client.enqueueEvent(event(1));
  const stopping = client.stop({ final: true });
  await started.promise;
  mock.timers.tick(25);
  await stopping;
  expect(client.size).toBe(0);
});

test("serializes concurrent flushes without duplicating a queued batch", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bodies: Uint8Array[] = [];
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    maxEventsPerUpload: 1,
    fetcher: () => async (_url, init) => {
      bodies.push(new Uint8Array(init!.body as Uint8Array));
      if (bodies.length === 1) {
        started.resolve();
        await release.promise;
      }
      return new Response(null, { status: 200 });
    },
  });
  client.enqueueEvent(event(1));
  client.enqueueEvent(event(2));
  const first = client.flush();
  await started.promise;
  const second = client.flush();
  release.resolve();
  await Promise.all([first, second]);
  expect(bodies).toHaveLength(2);
  expect(bodies.map((body) => Number(varintField(logRequestEvents(body).events[0]!, 1)))).toEqual([
    1_810_000_000_001,
    1_810_000_000_002,
  ]);
  expect(client.size).toBe(0);
});

test("bounds shutdown while a periodic upload is already in flight", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const hanging = Promise.withResolvers<Response>();
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    finalFlushTimeoutMs: 25,
    fetcher: () => async () => {
      started.resolve();
      return hanging.promise;
    },
  });
  client.enqueueEvent(event(1));
  const flushing = client.flush();
  await started.promise;
  const stopping = client.stop({ final: true });
  mock.timers.tick(25);
  await stopping;
  expect(client.size).toBe(0);
  hanging.resolve(new Response(null, { status: 200 }));
  await flushing;
});

test("keeps a 401 drop when response body cancellation fails", async () => {
  let attempts = 0;
  let lastResult: number | undefined;
  const response = {
    status: 401,
    body: { cancel: () => Promise.reject(new Error("cancel failed")) },
  } as unknown as Response;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async () => {
      attempts++;
      return response;
    },
    onUploadFinished: (stats) => { lastResult = stats.uploadResult; },
  });
  client.enqueueEvent(event(1));
  await client.flush();
  expect(attempts).toBe(1);
  expect(client.size).toBe(0);
  expect(lastResult).toBe(UPLOAD_RESULT.DROP_AUTH_FAILURE);
  await client.flush();
  expect(attempts).toBe(1);
});

test("records malformed successful responses as deserialization failures", async () => {
  let lastStats: NativeTelemetryUploadStats | undefined;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    allowUnauthenticated: true,
    fetcher: () => async () => new Response(Uint8Array.of(0x80), { status: 200 }),
    onUploadFinished: (stats) => { lastStats = stats; },
  });
  client.enqueueEvent(event(1));
  await client.flush();
  expect(client.size).toBe(0);
  expect(lastStats?.uploadResult).toBe(UPLOAD_RESULT.DROP_RESPONSE_DESERIALIZATION);
  expect(lastStats?.droppedByDeserialization).toBe(1);
});

test("rejects overflowing ten-byte varints in successful responses", async () => {
  const overflowing = Uint8Array.of(0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02);
  expect(decodeFields(overflowing)).toBeUndefined();
  let lastStats: NativeTelemetryUploadStats | undefined;
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    allowUnauthenticated: true,
    fetcher: () => async () => new Response(overflowing, { status: 200 }),
    onUploadFinished: (stats) => { lastStats = stats; },
  });
  client.enqueueEvent(event(1));
  await client.flush();
  expect(client.size).toBe(0);
  expect(lastStats?.uploadResult).toBe(UPLOAD_RESULT.DROP_RESPONSE_DESERIALIZATION);
  expect(lastStats?.droppedByDeserialization).toBe(1);
});

test("retains events for 408, 429 and 5xx, and drops non-retryable statuses", async () => {
  const statuses = [408, 429, 503];
  const bodies: Uint8Array[] = [];
  const uploads: NativeTelemetryUploadStats[] = [];
  const client = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async (_url, init) => {
      bodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: statuses.shift() ?? 200 });
    },
    onUploadFinished: (stats) => { uploads.push(stats); },
  });
  client.enqueueEvent(event(1));
  for (const status of [408, 429, 503]) {
    await client.flush();
    expect(client.size).toBe(1);
    expect(uploads.at(-1)?.httpStatus).toBe(status);
    expect(uploads.at(-1)?.uploadResult).toBe(UPLOAD_RESULT.RETRYABLE);
    expect(uploads.at(-1)?.eventsBacklogged).toBe(1);
  }
  await client.flush();
  expect(client.size).toBe(0);
  expect(uploads.at(-1)?.httpStatus).toBe(200);
  expect(logRequestEvents(bodies[0]!).events[0]).toEqual(logRequestEvents(bodies[3]!).events[0]);

  let dropped = 0;
  const noContent = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token",
    fetcher: () => async () => new Response(null, { status: 204 }),
    onUploadFinished: (stats) => { dropped = stats.droppedByNotSuccessNotRetryable ?? 0; },
  });
  noContent.enqueueEvent(event(1));
  await noContent.flush();
  expect(noContent.size).toBe(0);
  expect(dropped).toBe(1);
  await noContent.stop();
});

test("retries 401 with a refreshed token within the budget and drops when no replacement exists", async () => {
  const authorizations: string[] = [];
  const refreshed = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: (refresh) => refresh ? "token-2" : "token-1",
    fetcher: () => async (_url, init) => {
      const headers = new Headers(init!.headers);
      authorizations.push(headers.get("authorization") ?? "");
      return new Response(null, { status: authorizations.length === 1 ? 401 : 200 });
    },
  });
  refreshed.enqueueEvent(event(1));
  await refreshed.flush();
  expect(authorizations).toEqual(["Bearer token-1", "Bearer token-2"]);
  expect(refreshed.size).toBe(0);
  await refreshed.stop();

  let attempts = 0;
  let lastResult: number | undefined;
  const exhausted = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => "token-1",
    fetcher: () => async () => {
      attempts++;
      return new Response(null, { status: 401 });
    },
    onUploadFinished: (stats) => { lastResult = stats.uploadResult; },
  });
  exhausted.enqueueEvent(event(1));
  await exhausted.flush();
  expect(attempts).toBe(1);
  expect(exhausted.size).toBe(0);
  expect(lastResult).toBe(UPLOAD_RESULT.DROP_AUTH_FAILURE);
  await exhausted.stop();
});

test("defers missing auth up to three times and can send unauthenticated on final", async () => {
  let attempts = 0;
  const deferring = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => undefined,
    fetcher: () => async () => {
      attempts++;
      return new Response(null, { status: 200 });
    },
  });
  deferring.enqueueEvent(event(1));
  for (let index = 0; index < 3; index++) {
    await deferring.flush();
    expect(attempts).toBe(0);
    expect(deferring.size).toBe(1);
  }
  await deferring.stop({ final: true });
  expect(attempts).toBe(1);
  expect(deferring.size).toBe(0);

  let authHeader: string | null | undefined;
  const unauth = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo,
    tokenProvider: () => undefined,
    allowUnauthenticatedOnAuthFailure: true,
    fetcher: () => async (_url, init) => {
      authHeader = new Headers(init!.headers).get("authorization");
      return new Response(null, { status: 200 });
    },
  });
  unauth.enqueueEvent(event(1));
  for (let index = 0; index < 4; index++) await unauth.flush();
  expect(unauth.size).toBe(0);
  expect(authHeader).toBeNull();
});

test("combines consecutive events into one request body with the native envelope order", () => {
  const body = buildLogRequest(clientInfo, CLI_LOG_SOURCE, [encodeTelemetryEvent(event(1)), encodeTelemetryEvent(event(2))], 1234);
  const fields = decodeFields(body)!;
  expect(fields.map((field) => field.field)).toEqual([1, 2, 3, 3, 4]);
  expect(Number(varintField(fields, 2))).toBe(CLI_LOG_SOURCE);
  expect(Number(varintField(fields, 4))).toBe(1234);
});

test("partitions report windows and report routing by originating transport", async () => {
  const firstBodies: Uint8Array[] = [];
  const secondBodies: Uint8Array[] = [];
  const firstFetcher: FetchImpl = async (_url, init) => {
    firstBodies.push(new Uint8Array(init!.body as Uint8Array));
    return new Response(null, { status: 200 });
  };
  const secondFetcher: FetchImpl = async (_url, init) => {
    secondBodies.push(new Uint8Array(init!.body as Uint8Array));
    return new Response(null, { status: 200 });
  };
  const now = 1_810_000_000_000;
  const metalogger = new NativeTelemetryMetalogger({
    clientInfo,
    fetcher: () => firstFetcher,
    now: () => now,
    checkIntervalMs: 60_000,
  });
  metalogger.recordLogged(2, firstFetcher);
  metalogger.recordDropped(1, firstFetcher);
  metalogger.recordUpload(uploadStats({ uploadPayloadSizeBytes: 100 }), firstFetcher);
  metalogger.recordLogged(3, secondFetcher);
  metalogger.recordDropped(4, secondFetcher);
  metalogger.recordUpload(uploadStats({ uploadPayloadSizeBytes: 200 }), secondFetcher);
  await metalogger.stop({ final: true });
  expect(firstBodies).toHaveLength(1);
  expect(secondBodies).toHaveLength(1);
  const firstWindow = reportWindow(firstBodies[0]!).window;
  expect(varintField(firstWindow, 15)).toBe(2n);
  expect(varintField(firstWindow, 18)).toBe(1n);
  expect(firstWindow.filter((field) => field.field === 16)).toHaveLength(1);
  const secondWindow = reportWindow(secondBodies[0]!).window;
  expect(varintField(secondWindow, 15)).toBe(3n);
  expect(varintField(secondWindow, 18)).toBe(4n);
  expect(secondWindow.filter((field) => field.field === 16)).toHaveLength(1);
});

test("generates logger_id from Unix seconds in the high 32 bits", () => {
  const now = 1_810_000_000_123;
  const loggerId = generateLoggerId(now);
  expect(loggerId >> 32n).toBe(BigInt(Math.floor(now / 1000)));
});

test("accumulates metalogger windows and flushes final windows with sequence and finality", async () => {
  let now = 1_810_000_000_000;
  const reportBodies: Uint8Array[] = [];
  const reportClient = new NativeClearcutClient({
    logSource: UPLOAD_REPORT_LOG_SOURCE,
    clientInfo,
    allowUnauthenticated: true,
    now: () => now,
    fetcher: () => async (_url, init) => {
      reportBodies.push(new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200 });
    },
  });
  const metalogger = new NativeTelemetryMetalogger({
    clientInfo,
    fetcher: () => async () => new Response(null, { status: 200 }),
    now: () => now,
    checkIntervalMs: 60_000,
    reportClient,
  });
  metalogger.recordLogged(2);
  metalogger.recordDropped(1);
  metalogger.recordUpload(uploadStats({ uploadPayloadSizeBytes: 600_000, httpRequestContentBytes: 600_000 }));
  expect(metalogger.currentWindow.numRecordsLogged).toBe(2);
  expect(metalogger.currentWindow.uploads).toHaveLength(1);
  now += 300_000;
  metalogger.recordUpload(uploadStats({ uploadPayloadSizeBytes: 500_000, httpRequestContentBytes: 500_000 }));
  expect(reportClient.size).toBe(1);
  const firstWindow = metalogger.currentWindow;
  expect(firstWindow.sequenceNumber).toBe(1);
  expect(firstWindow.numRecordsLogged).toBe(0);
  await reportClient.flush();
  expect(reportBodies).toHaveLength(1);
  const flushed = reportWindow(reportBodies[0]!);
  expect(flushed.batch.logSource).toBe(UPLOAD_REPORT_LOG_SOURCE);
  expect(flushed.batch.events[0]!.map((field) => field.field)).toEqual([1, 6]);
  expect(Number(varintField(flushed.window, 10)! >> 32n)).toBe(Math.floor(1_810_000_000_000 / 1000));
  expect(Number(varintField(flushed.window, 11))).toBe(0);
  expect(Number(varintField(flushed.window, 12))).toBe(CLI_LOG_SOURCE);
  expect(Number(varintField(flushed.window, 15))).toBe(2);
  expect(varintField(flushed.window, 18)).toBe(1n);
  expect(flushed.window.filter((field) => field.field === 16)).toHaveLength(2);
  expect(varintField(flushed.window, 17)).toBeUndefined();

  metalogger.recordLogged(1);
  now += 100;
  await metalogger.stop({ final: true });
  expect(reportBodies).toHaveLength(2);
  const finalWindow = reportWindow(reportBodies[1]!);
  expect(Number(varintField(finalWindow.window, 11))).toBe(1);
  expect(varintField(finalWindow.window, 17)).toBe(1n);
  expect(Number(varintField(finalWindow.window, 15))).toBe(1);
});

test("metalogger checks every 60 seconds and flushes windows older than one hour", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_810_000_000_000;
  const reportClient = new NativeClearcutClient({
    logSource: UPLOAD_REPORT_LOG_SOURCE,
    clientInfo,
    allowUnauthenticated: true,
    now: () => now,
    flushIntervalMs: 1_000_000,
    fetcher: () => async () => new Response(null, { status: 200 }),
  });
  const metalogger = new NativeTelemetryMetalogger({
    clientInfo,
    fetcher: () => async () => new Response(null, { status: 200 }),
    now: () => now,
    reportClient,
  });
  metalogger.recordLogged(4);
  now += 3_599_000;
  mock.timers.tick(60_000);
  expect(reportClient.size).toBe(0);
  now += 1_000;
  mock.timers.tick(60_000);
  expect(reportClient.size).toBe(1);
  expect(metalogger.currentWindow.sequenceNumber).toBe(1);
  metalogger.drop();
});

test("report events carry ClearcutGolangClientTelemetry windows on source 2992", () => {
  const window = {
    loggerId: generateLoggerId(1_810_000_000_000),
    sequenceNumber: 3,
    logSource: CLI_LOG_SOURCE,
    windowStartTimeMs: 1_810_000_000_000,
    windowEndTimeMs: 1_810_000_001_000,
    numRecordsLogged: 7,
    uploads: [uploadStats()],
    isFinal: true,
    droppedByBufferFull: 2,
  };
  const encoded = encodeUploadReportEvent(window, 1_810_000_001_000);
  const fields = decodeFields(encoded)!;
  expect(fields.map((field) => field.field)).toEqual([1, 6]);
  const source = decodeFields(fields.find((field) => field.field === 6)!.value as Uint8Array)!;
  expect(source.map((field) => field.field)).toEqual([10]);
  const decoded = decodeFields(source[0]!.value as Uint8Array)!;
  expect(Number(varintField(decoded, 11))).toBe(3);
  expect(varintField(decoded, 17)).toBe(1n);
  expect(varintField(decoded, 18)).toBe(2n);
});
