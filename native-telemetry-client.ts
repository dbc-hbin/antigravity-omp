import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { randomBytes } from "node:crypto";
import {
  concatBytes,
  decodeFields,
  fieldBytes,
  fieldVarint,
  varintField,
} from "./native-protobuf";
import { encodeTelemetryEvent, type NativeTelemetryEvent } from "./native-telemetry-events";

export const TELEMETRY_URL = "https://play.googleapis.com/log";
export const CLI_LOG_SOURCE = 2747;
export const UPLOAD_REPORT_LOG_SOURCE = 2992;
export const CLEARCUT_MAX_EVENTS_PER_UPLOAD = 200;
export const CLEARCUT_FLUSH_INTERVAL_MS = 5_000;
export const CLEARCUT_MAX_QUEUED_EVENTS = 100_000;
export const CLEARCUT_MAX_QUEUED_BYTES = 512 * 1024 * 1024;
export const CLEARCUT_MAX_UPLOAD_BYTES = 120 * 1024 * 1024;
export const METALOGGER_CHECK_INTERVAL_MS = 60_000;
export const METALOGGER_MAX_WINDOW_AGE_MS = 3_600_000;
export const METALOGGER_STATS_WINDOW_AGE_MS = 300_000;
export const METALOGGER_STATS_FLUSH_BYTES = 1_048_576;
export const AUTH_DEFER_LIMIT = 3;
export const UNAUTHORIZED_RETRY_BUDGET = 3;

export const UPLOAD_RESULT = {
  UNKNOWN: 0,
  SUCCESS: 1,
  NO_EVENTS: 2,
  RETRYABLE: 10,
  RETRYABLE_UNINSTRUMENTED: 11,
  RETRYABLE_AUTH_FAILURE: 15,
  DROP: 100,
  DROP_AUTH_FAILURE: 102,
  DROP_RESPONSE_READ_FAILURE: 201,
  DROP_RESPONSE_DESERIALIZATION: 202,
} as const;

export interface NativeTelemetryUploadStats {
  readonly uploadStartTimeMs: number;
  readonly eventsAttempted: number;
  readonly httpStatus?: number | undefined;
  readonly eventsUploaded?: number | undefined;
  readonly droppedBySerialization?: number | undefined;
  readonly droppedByNotSuccessNotRetryable?: number | undefined;
  readonly droppedByReadFailure?: number | undefined;
  readonly droppedByDeserialization?: number | undefined;
  readonly eventsRemovedFromBuffer?: number | undefined;
  readonly uploadEndTimeMs: number;
  readonly uploadPayloadSizeBytes: number;
  readonly httpRequestContentBytes: number;
  readonly uploadResult: number;
  readonly eventsBacklogged: number;
  readonly isFinal?: boolean | undefined;
  readonly errorTypeIndex?: number | undefined;
}

export interface NativeTelemetryWindow {
  readonly loggerId: bigint;
  readonly sequenceNumber: number;
  readonly logSource: number;
  readonly windowStartTimeMs: number;
  windowEndTimeMs: number;
  numRecordsLogged: number;
  readonly uploads: NativeTelemetryUploadStats[];
  isFinal: boolean;
  droppedByBufferFull: number;
}

export interface NativeClearcutClientOptions {
  readonly logSource: number;
  readonly clientInfo: Uint8Array;
  readonly fetcher: () => FetchImpl;
  readonly tokenProvider?: ((refresh: boolean) => Promise<string | undefined> | string | undefined) | undefined;
  readonly allowUnauthenticated?: boolean | undefined;
  readonly allowUnauthenticatedOnAuthFailure?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly finalFlushTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly flushIntervalMs?: number | undefined;
  readonly maxEventsPerUpload?: number | undefined;
  readonly maxQueuedEvents?: number | undefined;
  readonly maxQueuedBytes?: number | undefined;
  readonly maxUploadBytes?: number | undefined;
  readonly authDeferLimit?: number | undefined;
  readonly unauthorizedRetryBudget?: number | undefined;
  readonly onEventsLogged?: ((count: number, fetcher?: FetchImpl) => void) | undefined;
  readonly onEventsDropped?: ((count: number, fetcher?: FetchImpl) => void) | undefined;
  readonly onUploadFinished?: ((stats: NativeTelemetryUploadStats, fetcher?: FetchImpl) => void) | undefined;
}

interface QueuedEvent {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly fetcher?: FetchImpl | undefined;
  readonly onSettled?: ((delivered: boolean) => void) | undefined;
}

type TimerHandle = number | NodeJS.Timeout;

function unrefTimer(handle: unknown): void {
  if (handle && typeof handle === "object" && "unref" in handle && typeof handle.unref === "function") {
    handle.unref();
  }
}

function logEventBytes(event: NativeTelemetryEvent): Uint8Array<ArrayBuffer> {
  return encodeTelemetryEvent(event);
}

export function buildLogRequest(
  clientInfo: Uint8Array,
  logSource: number,
  events: readonly Uint8Array[],
  requestTimeMs: number,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    fieldBytes(1, clientInfo),
    fieldVarint(2, logSource),
    ...events.map((event) => fieldBytes(3, event)),
    fieldVarint(4, requestTimeMs),
  );
}

export function generateLoggerId(nowMs: number): bigint {
  const seconds = BigInt(Math.floor(nowMs / 1000));
  const low = BigInt(randomBytes(4).readUInt32BE(0));
  return (seconds << 32n) | low;
}

function encodeUploadStats(stats: NativeTelemetryUploadStats): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [
    fieldVarint(10, stats.uploadStartTimeMs),
    fieldVarint(11, stats.eventsAttempted),
  ];
  if (stats.httpStatus !== undefined) parts.push(fieldVarint(12, stats.httpStatus));
  if (stats.eventsUploaded) parts.push(fieldVarint(13, stats.eventsUploaded));
  if (stats.droppedBySerialization) parts.push(fieldVarint(14, stats.droppedBySerialization));
  if (stats.droppedByNotSuccessNotRetryable) parts.push(fieldVarint(15, stats.droppedByNotSuccessNotRetryable));
  if (stats.droppedByReadFailure) parts.push(fieldVarint(16, stats.droppedByReadFailure));
  if (stats.droppedByDeserialization) parts.push(fieldVarint(17, stats.droppedByDeserialization));
  if (stats.eventsRemovedFromBuffer) parts.push(fieldVarint(18, stats.eventsRemovedFromBuffer));
  parts.push(fieldVarint(19, stats.uploadEndTimeMs));
  parts.push(fieldVarint(20, stats.uploadPayloadSizeBytes));
  parts.push(fieldVarint(21, stats.httpRequestContentBytes));
  parts.push(fieldVarint(22, stats.uploadResult));
  parts.push(fieldVarint(23, stats.eventsBacklogged));
  if (stats.isFinal) parts.push(fieldVarint(24, 1));
  if (stats.errorTypeIndex !== undefined) parts.push(fieldBytes(25, fieldVarint(1, stats.errorTypeIndex)));
  return concatBytes(...parts);
}

export function encodeTelemetryWindow(window: NativeTelemetryWindow): Uint8Array<ArrayBuffer> {
  return concatBytes(
    fieldVarint(10, window.loggerId),
    fieldVarint(11, window.sequenceNumber),
    fieldVarint(12, window.logSource),
    fieldVarint(13, window.windowStartTimeMs),
    fieldVarint(14, window.windowEndTimeMs),
    fieldVarint(15, window.numRecordsLogged),
    ...window.uploads.map((upload) => fieldBytes(16, encodeUploadStats(upload))),
    ...(window.isFinal ? [fieldVarint(17, 1)] : []),
    ...(window.droppedByBufferFull ? [fieldVarint(18, window.droppedByBufferFull)] : []),
  );
}

export function encodeUploadReportEvent(
  window: NativeTelemetryWindow,
  timestampMs: number,
): Uint8Array<ArrayBuffer> {
  const source = fieldBytes(10, encodeTelemetryWindow(window));
  // Native metalogger LogEvents carry only event_time_ms and source_extension.
  return concatBytes(fieldVarint(1, timestampMs), fieldBytes(6, source));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function parseNextRequestWaitMillis(body: Uint8Array): number | undefined {
  const fields = decodeFields(body);
  if (!fields) throw new Error("Invalid Clearcut response protobuf");
  const value = varintField(fields, 1);
  return value === undefined ? undefined : Number(value);
}

export class NativeClearcutClient {
  private readonly options: NativeClearcutClientOptions;
  private readonly queue: QueuedEvent[] = [];
  private queuedBytes = 0;
  private timer: TimerHandle | undefined;
  private running = false;
  private stopped = false;
  private inFlight: Promise<void> | undefined;
  private operation: Promise<void> = Promise.resolve();
  private serverWaitMs = 0;
  private authDeferred = 0;
  private readonly lifetime = new AbortController();
  private readonly stopAbort = new AbortController();
  private uploadFetcher: FetchImpl | undefined;
  private readonly now: () => number;

  constructor(options: NativeClearcutClientOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.queue.length;
  }

  get bytes(): number {
    return this.queuedBytes;
  }

  /** Enqueue one serialized LogEvent. Native drops the incoming event when the queue is full. */
  enqueueEvent(event: NativeTelemetryEvent, fetcher?: FetchImpl, onSettled?: (delivered: boolean) => void): boolean {
    return this.enqueueBytes(logEventBytes(event), fetcher, onSettled);
  }

  enqueueBytes(bytes: Uint8Array, fetcher?: FetchImpl, onSettled?: (delivered: boolean) => void): boolean {
    if (this.stopped) {
      onSettled?.(false);
      return false;
    }
    const maxEvents = this.options.maxQueuedEvents ?? CLEARCUT_MAX_QUEUED_EVENTS;
    const maxBytes = this.options.maxQueuedBytes ?? CLEARCUT_MAX_QUEUED_BYTES;
    const size = bytes.byteLength;
    if (this.queue.length >= maxEvents || this.queuedBytes + size > maxBytes) {
      this.options.onEventsDropped?.(1, fetcher);
      onSettled?.(false);
      return false;
    }
    this.queue.push({
      bytes,
      size,
      ...(fetcher ? { fetcher } : {}),
      ...(onSettled ? { onSettled } : {}),
    });
    this.queuedBytes += size;
    this.options.onEventsLogged?.(1, fetcher);
    this.ensureLoop();
    return true;
  }

  private intervalMs(): number {
    return Math.max(
      this.options.flushIntervalMs ?? CLEARCUT_FLUSH_INTERVAL_MS,
      this.serverWaitMs,
    );
  }

  private ensureLoop(): void {
    if (this.stopped || this.running || this.timer || this.queue.length === 0) return;
    this.running = true;
    this.schedule();
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.operation.then(task, task);
    this.operation = run.catch(() => undefined);
    this.inFlight = run;
    void run.then(
      () => { if (this.inFlight === run) this.inFlight = undefined; },
      () => { if (this.inFlight === run) this.inFlight = undefined; },
    );
    return run;
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped) return;
      this.running = true;
      void this.serialize(() => this.drainOne()).catch(() => undefined);
    }, this.intervalMs());
    unrefTimer(this.timer);
  }

  private async drainOne(): Promise<void> {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.running = true;
    try {
      await this.performFlush({ isFinal: false });
    } finally {
      if (!this.stopped && this.queue.length > 0) this.schedule();
      else if (!this.stopped) this.running = false;
    }
  }

  /** Force a normal flush immediately and leave any retryable events queued. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.serialize(() => this.drainOne());
  }

  /** Drop everything without an upload and cancel any in-flight request. */
  drop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.clearQueue(false);
    if (!this.lifetime.signal.aborted) this.lifetime.abort();
    if (!this.stopAbort.signal.aborted) this.stopAbort.abort();
  }

  /** Flush and stop. Native performs one bounded final flush and does not promise full drain. */
  async stop(options: { final?: boolean } = { final: true }): Promise<void> {
    if (this.stopped && !options.final) return;
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const wantsFinal = options.final !== false && this.queue.length > 0;
    const deadline = wantsFinal ? new AbortController() : undefined;
    const timeout = deadline
      ? setTimeout(() => {
          deadline.abort();
          if (!this.stopAbort.signal.aborted) this.stopAbort.abort();
        }, this.options.finalFlushTimeoutMs ?? 10_000)
      : undefined;
    if (timeout) unrefTimer(timeout);
    try {
      if (this.inFlight) {
        const current = this.inFlight;
        if (deadline) {
          await Promise.race([
            current.then(() => undefined, () => undefined),
            new Promise<void>((resolve) => {
              if (deadline.signal.aborted) {
                resolve();
                return;
              }
              deadline.signal.addEventListener("abort", () => resolve(), { once: true });
            }),
          ]);
        } else {
          await current.catch(() => undefined);
        }
      }
      if (wantsFinal && deadline && this.queue.length > 0 && !deadline.signal.aborted) {
        const finalFlush = this.performFlush({ isFinal: true, finalSignal: deadline.signal });
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          if (deadline.signal.aborted) {
            resolve();
            return;
          }
          onAbort = () => resolve();
          deadline.signal.addEventListener("abort", onAbort, { once: true });
        });
        await Promise.race([finalFlush.catch(() => undefined), aborted]);
        if (onAbort) deadline.signal.removeEventListener("abort", onAbort);
      }
    } finally {
      clearTimeout(timeout);
      this.clearQueue(false);
    }
  }

  private selectBatch(): QueuedEvent[] {
    const maxEvents = this.options.maxEventsPerUpload ?? CLEARCUT_MAX_EVENTS_PER_UPLOAD;
    const maxUploadBytes = this.options.maxUploadBytes ?? CLEARCUT_MAX_UPLOAD_BYTES;
    const selected: QueuedEvent[] = [];
    const fetcher = this.queue[0]?.fetcher;
    let bytes = 0;
    for (const event of this.queue) {
      if (selected.length >= maxEvents) break;
      if (selected.length > 0 && event.fetcher !== fetcher) break;
      if (selected.length > 0 && bytes + event.size > maxUploadBytes) break;
      selected.push(event);
      bytes += event.size;
    }
    return selected;
  }

  private removePrefix(count: number, delivered: boolean): void {
    const removed = this.queue.splice(0, count);
    for (const event of removed) {
      this.queuedBytes -= event.size;
      event.onSettled?.(delivered);
    }
  }

  private clearQueue(delivered: boolean): void {
    const removed = this.queue.splice(0);
    this.queuedBytes = 0;
    for (const event of removed) event.onSettled?.(delivered);
  }

  private async resolveToken(refresh: boolean): Promise<string | undefined> {
    const provider = this.options.tokenProvider;
    if (!provider) return undefined;
    try {
      const token = await provider(refresh);
      return token && token.trim() ? token.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private async performFlush(options: { isFinal: boolean; finalSignal?: AbortSignal }): Promise<void> {
    if (this.queue.length === 0) return;
    const selected = this.selectBatch();
    if (selected.length === 0) return;
    const uploadFetcher = selected[0]?.fetcher ?? this.options.fetcher();
    this.uploadFetcher = uploadFetcher;
    const body = buildLogRequest(
      this.options.clientInfo,
      this.options.logSource,
      selected.map((event) => event.bytes),
      this.now(),
    );
    const uploadStart = this.now();
    let token = await this.resolveToken(false);
    if (this.lifetime.signal.aborted) return;
    const requiresAuth = this.options.tokenProvider !== undefined && !this.options.allowUnauthenticated;
    if (requiresAuth && !token) {
      this.authDeferred++;
      const limit = this.options.authDeferLimit ?? AUTH_DEFER_LIMIT;
      if (this.authDeferred <= limit) {
        this.schedule();
        return;
      }
      if (!this.options.allowUnauthenticatedOnAuthFailure && !options.isFinal) {
        this.removePrefix(selected.length, false);
        this.emitUpload({
          uploadStartTimeMs: uploadStart,
          eventsAttempted: selected.length,
          droppedByNotSuccessNotRetryable: selected.length,
          eventsRemovedFromBuffer: selected.length,
          uploadEndTimeMs: this.now(),
          uploadPayloadSizeBytes: body.byteLength,
          httpRequestContentBytes: body.byteLength,
          uploadResult: UPLOAD_RESULT.DROP_AUTH_FAILURE,
          eventsBacklogged: this.queue.length,
          isFinal: options.isFinal,
        });
        return;
      }
      token = undefined;
    } else if (token) {
      this.authDeferred = 0;
    }

    const maxWrapBytes = body.byteLength;
    let status: number | undefined;
    let nextWait: number | undefined;
    let responseReadFailure = false;
    let responseDeserializationFailure = false;
    let networkFailure = false;
    let unauthorizedRetries = 0;
    let lastToken = token;
    const budget = this.options.unauthorizedRetryBudget ?? UNAUTHORIZED_RETRY_BUDGET;
    const signals = [
      this.lifetime.signal,
      this.stopAbort.signal,
      ...(this.options.signal ? [this.options.signal] : []),
      ...(options.finalSignal ? [options.finalSignal] : []),
    ];
    const signal: AbortSignal = AbortSignal.any(signals);

    for (;;) {
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "User-Agent": "Go-http-client/2.0",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const requestOptions = {
        method: "POST",
        headers,
        body: new Uint8Array(body),
        http2: true,
        gzipPolicy: token ? "clearcut" : "none",
        signal,
      } as const;
      let response: Response | undefined;
      try {
        response = await uploadFetcher(TELEMETRY_URL, requestOptions);
      } catch {
        status = undefined;
        networkFailure = true;
      }
      if (response) {
        status = response.status;
        if (status === 200) {
          try {
            const raw = new Uint8Array(await response.arrayBuffer());
            try {
              nextWait = parseNextRequestWaitMillis(raw);
            } catch {
              responseDeserializationFailure = true;
            }
          } catch {
            responseReadFailure = true;
          }
        } else {
          try {
            await response.body?.cancel();
          } catch {
            // The HTTP status is already known; body disposal failures must not
            // turn a deterministic drop into a retryable network failure.
          }
        }
        networkFailure = false;
      }

      if (status === 401 && unauthorizedRetries < budget) {
        const refreshed = await this.resolveToken(true);
        if (refreshed && refreshed !== lastToken) {
          unauthorizedRetries++;
          token = refreshed;
          lastToken = refreshed;
          continue;
        }
      }
      break;
    }

    if (nextWait !== undefined) this.serverWaitMs = Math.max(0, nextWait);
    const uploadEnd = this.now();
    if (networkFailure) {
      if (signal.aborted) {
        this.clearQueue(false);
        return;
      }
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.RETRYABLE_UNINSTRUMENTED,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    if (status === 200 && responseReadFailure) {
      this.removePrefix(selected.length, false);
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        httpStatus: status,
        droppedByReadFailure: selected.length,
        eventsRemovedFromBuffer: selected.length,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.DROP_RESPONSE_READ_FAILURE,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    if (status === 200 && responseDeserializationFailure) {
      this.removePrefix(selected.length, false);
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        httpStatus: status,
        droppedByDeserialization: selected.length,
        eventsRemovedFromBuffer: selected.length,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.DROP_RESPONSE_DESERIALIZATION,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    if (status === 200) {
      this.removePrefix(selected.length, true);
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        httpStatus: status,
        eventsUploaded: selected.length,
        eventsRemovedFromBuffer: selected.length,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.SUCCESS,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    if (status === 401) {
      this.removePrefix(selected.length, false);
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        httpStatus: status,
        droppedByNotSuccessNotRetryable: selected.length,
        eventsRemovedFromBuffer: selected.length,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.DROP_AUTH_FAILURE,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    if (status !== undefined && isRetryableStatus(status)) {
      this.emitUpload({
        uploadStartTimeMs: uploadStart,
        eventsAttempted: selected.length,
        httpStatus: status,
        uploadEndTimeMs: uploadEnd,
        uploadPayloadSizeBytes: maxWrapBytes,
        httpRequestContentBytes: maxWrapBytes,
        uploadResult: UPLOAD_RESULT.RETRYABLE,
        eventsBacklogged: this.queue.length,
        isFinal: options.isFinal,
      });
      return;
    }

    this.removePrefix(selected.length, false);
    this.emitUpload({
      uploadStartTimeMs: uploadStart,
      eventsAttempted: selected.length,
      ...(status === undefined ? {} : { httpStatus: status }),
      droppedByNotSuccessNotRetryable: selected.length,
      eventsRemovedFromBuffer: selected.length,
      uploadEndTimeMs: uploadEnd,
      uploadPayloadSizeBytes: maxWrapBytes,
      httpRequestContentBytes: maxWrapBytes,
      uploadResult: UPLOAD_RESULT.DROP,
      eventsBacklogged: this.queue.length,
      isFinal: options.isFinal,
    });
  }

  private emitUpload(stats: NativeTelemetryUploadStats): void {
    this.options.onUploadFinished?.(stats, this.uploadFetcher);
  }
}

export interface NativeMetaloggerOptions {
  readonly clientInfo: Uint8Array;
  readonly fetcher: () => FetchImpl;
  readonly signal?: AbortSignal | undefined;
  readonly now?: (() => number) | undefined;
  readonly reportClient?: NativeClearcutClient | undefined;
  readonly checkIntervalMs?: number | undefined;
}

interface MetaloggerWindowState {
  readonly client: NativeClearcutClient;
  readonly window: NativeTelemetryWindow;
  dirty: boolean;
  statsBytes: number;
}

export class NativeTelemetryMetalogger {
  private readonly options: NativeMetaloggerOptions;
  private readonly now: () => number;
  private readonly defaultReportClient: NativeClearcutClient;
  private readonly windows = new Map<FetchImpl | undefined, MetaloggerWindowState>();
  private timer: TimerHandle | undefined;
  private stopped = false;
  private finalizing = false;
  private sequence = 0;

  constructor(options: NativeMetaloggerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.defaultReportClient = options.reportClient ?? new NativeClearcutClient({
      logSource: UPLOAD_REPORT_LOG_SOURCE,
      clientInfo: options.clientInfo,
      fetcher: options.fetcher,
      allowUnauthenticated: true,
      signal: options.signal,
      now: options.now,
    });
    this.windows.set(undefined, this.newWindowState(this.defaultReportClient));
    this.scheduleCheck(options.checkIntervalMs ?? METALOGGER_CHECK_INTERVAL_MS);
  }

  get currentWindow(): NativeTelemetryWindow {
    const state = this.windows.get(undefined) ?? this.windows.values().next().value;
    if (!state) throw new Error("Missing telemetry report window");
    return state.window;
  }

  private newWindowState(client: NativeClearcutClient): MetaloggerWindowState {
    const now = this.now();
    return {
      client,
      window: {
        loggerId: generateLoggerId(now),
        sequenceNumber: this.sequence++,
        logSource: CLI_LOG_SOURCE,
        windowStartTimeMs: now,
        windowEndTimeMs: now,
        numRecordsLogged: 0,
        uploads: [],
        isFinal: false,
        droppedByBufferFull: 0,
      },
      dirty: false,
      statsBytes: 0,
    };
  }

  private stateFor(fetcher: FetchImpl | undefined): MetaloggerWindowState {
    const existing = this.windows.get(fetcher);
    if (existing) return existing;
    const client = new NativeClearcutClient({
      logSource: UPLOAD_REPORT_LOG_SOURCE,
      clientInfo: this.options.clientInfo,
      fetcher: () => fetcher!,
      allowUnauthenticated: true,
      signal: this.options.signal,
      now: this.options.now,
    });
    const state = this.newWindowState(client);
    this.windows.set(fetcher, state);
    return state;
  }

  private scheduleCheck(intervalMs: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.maybeFlush();
      if (!this.stopped) this.scheduleCheck(intervalMs);
    }, intervalMs);
    unrefTimer(this.timer);
  }

  recordLogged(count: number, fetcher?: FetchImpl): void {
    if (this.stopped || count <= 0) return;
    const state = this.stateFor(fetcher);
    state.window.numRecordsLogged += count;
    state.window.windowEndTimeMs = this.now();
    state.dirty = true;
  }

  recordDropped(count: number, fetcher?: FetchImpl): void {
    if (this.stopped || count <= 0) return;
    const state = this.stateFor(fetcher);
    state.window.droppedByBufferFull += count;
    state.window.windowEndTimeMs = this.now();
    state.dirty = true;
  }

  recordUpload(stats: NativeTelemetryUploadStats, fetcher?: FetchImpl): void {
    if (this.stopped) return;
    const state = this.stateFor(fetcher);
    state.window.uploads.push(stats);
    state.window.windowEndTimeMs = this.now();
    state.statsBytes += stats.uploadPayloadSizeBytes;
    state.dirty = true;
    this.maybeFlush();
  }

  beginFinal(): void {
    this.finalizing = true;
  }

  async flush(): Promise<void> {
    const clients = new Set([...this.windows.values()].map((state) => state.client));
    await Promise.all([...clients].map((client) => client.flush()));
  }

  maybeFlush(): void {
    if (this.stopped || this.finalizing) return;
    const now = this.now();
    for (const [fetcher, state] of this.windows) {
      if (!state.dirty) continue;
      const age = Math.max(0, now - state.window.windowStartTimeMs);
      const shouldFlush = age >= METALOGGER_MAX_WINDOW_AGE_MS ||
        (age >= METALOGGER_STATS_WINDOW_AGE_MS && state.statsBytes > METALOGGER_STATS_FLUSH_BYTES);
      if (!shouldFlush) continue;
      state.window.windowEndTimeMs = now;
      state.client.enqueueBytes(encodeUploadReportEvent(state.window, now));
      this.windows.set(fetcher, this.newWindowState(state.client));
    }
  }

  drop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const state of this.windows.values()) state.client.drop();
  }

  async stop(options: { final?: boolean } = { final: true }): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const now = this.now();
    if (options.final !== false) {
      for (const state of this.windows.values()) {
        if (!state.dirty) continue;
        state.window.windowEndTimeMs = now;
        state.window.isFinal = true;
        state.client.enqueueBytes(encodeUploadReportEvent(state.window, now));
      }
    }
    const clients = new Set([...this.windows.values()].map((state) => state.client));
    await Promise.all([...clients].map((client) => client.stop({ final: options.final ?? true })));
  }
}
