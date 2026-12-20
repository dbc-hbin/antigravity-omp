import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveNativeClientIdentity } from "./native-identity";
import { nativeRuntimeFor, type NativeRuntime } from "./native-control";
import {
  concatBytes,
  fieldBytes,
  fieldString,
  fieldVarint,
} from "./native-protobuf";
import {
  buildNativeGenerationEvents,
  buildNativeStartupEvents,
  encodeTelemetryEvent,
  type NativeTelemetryEvent,
  type NativeTelemetryIdentity,
} from "./native-telemetry-events";
import {
  CLI_LOG_SOURCE,
  NativeClearcutClient,
  NativeTelemetryMetalogger,
} from "./native-telemetry-client";
import {
  createNativeTelemetryContext,
  type NativeTelemetryContext,
  type NativeTelemetryPhase,
} from "./native-telemetry-context";

export type { NativeTelemetryPhase };

const os = process.platform === "win32" ? "windows" : process.platform;

function wireArch(): string {
  if (process.arch === "x64") return "amd64";
  if (process.arch === "ia32") return "386";
  return process.arch;
}

function nativeIdentity(version: string): NativeTelemetryIdentity {
  return { version, os, arch: wireArch() };
}

export function nativeDesktopClientInfo(version: string, osName = os): Uint8Array<ArrayBuffer> {
  const nested = concatBytes(
    fieldString(3, osName),
    fieldString(6, version),
    fieldString(10, "antigravity-cli"),
  );
  return concatBytes(fieldVarint(1, 16), fieldBytes(3, nested));
}

export const NATIVE_REPORT_CLIENT_INFO = fieldVarint(1, 16);

const INITIALIZATION_EVENT_CODES = [10, 12] as const;
type InitializationEventCode = (typeof INITIALIZATION_EVENT_CODES)[number];

interface InitializationWaiter {
  readonly state: RuntimeTelemetryState;
  readonly fetcher: FetchImpl;
  readonly identity: NativeTelemetryIdentity;
  readonly context: NativeTelemetryContext;
}

interface InitializationClaim {
  readonly owner: RuntimeTelemetryState;
  readonly waiters: Map<RuntimeTelemetryState, InitializationWaiter>;
}

interface InitializationLedger {
  readonly delivered: Set<InitializationEventCode>;
  readonly pending: Map<InitializationEventCode, InitializationClaim>;
}

interface RuntimeTelemetryState {
  readonly runtime: NativeRuntime;
  readonly token: string;
  readonly defaultFetcher: FetchImpl;
  readonly trackingKeys: Set<string>;
  readonly localInitialization: Map<string, InitializationLedger>;
  readonly mainClient: NativeClearcutClient;
  readonly metalogger: NativeTelemetryMetalogger;
  readonly onAbort: () => void;
  expireHook?: (() => void) | undefined;
  stopped: boolean;
}

const telemetryStates = new Map<NativeRuntime, RuntimeTelemetryState>();
const initializationLedgersByAccount = new Map<string, Map<string, InitializationLedger>>();

function trackingKeyOf(context: NativeTelemetryContext): string | undefined {
  if (context.accountKey === undefined) return undefined;
  return JSON.stringify([context.accountKey, context.projectId ?? ""]);
}

function initializationLedgerFor(
  state: RuntimeTelemetryState,
  trackingKey: string | undefined,
  trajectoryId: string,
): InitializationLedger {
  let ledgers: Map<string, InitializationLedger>;
  if (trackingKey === undefined) {
    ledgers = state.localInitialization;
  } else {
    const existing = initializationLedgersByAccount.get(trackingKey);
    if (existing) {
      ledgers = existing;
    } else {
      ledgers = new Map();
      initializationLedgersByAccount.set(trackingKey, ledgers);
    }
  }
  let ledger = ledgers.get(trajectoryId);
  if (!ledger) {
    ledger = { delivered: new Set(), pending: new Map() };
    ledgers.set(trajectoryId, ledger);
  }
  return ledger;
}

function dropState(runtime: NativeRuntime, state: RuntimeTelemetryState): void {
  if (state.stopped) return;
  state.stopped = true;
  if (telemetryStates.get(runtime) === state) telemetryStates.delete(runtime);
  runtime.signal.removeEventListener("abort", state.onAbort);
  if (runtime.onExpire === state.expireHook) runtime.onExpire = undefined;
  state.mainClient.drop();
  state.metalogger.drop();
}

function createRuntimeState(
  runtime: NativeRuntime,
  token: string,
  fetcher: FetchImpl,
  identity: NativeTelemetryIdentity,
): RuntimeTelemetryState {
  let metalogger: NativeTelemetryMetalogger | undefined;
  const mainClient = new NativeClearcutClient({
    logSource: CLI_LOG_SOURCE,
    clientInfo: nativeDesktopClientInfo(identity.version),
    fetcher: () => fetcher,
    // Production telemetry uses the credential that created this runtime; OMP
    // refreshes credentials on the next generation rather than into a queued upload.
    tokenProvider: () => state.token,
    signal: runtime.signal,
    onEventsLogged: (count, uploadFetcher) => metalogger?.recordLogged(count, uploadFetcher),
    onEventsDropped: (count, uploadFetcher) => metalogger?.recordDropped(count, uploadFetcher),
    onUploadFinished: (stats, uploadFetcher) => metalogger?.recordUpload(stats, uploadFetcher),
  });
  metalogger = new NativeTelemetryMetalogger({
    clientInfo: NATIVE_REPORT_CLIENT_INFO,
    fetcher: () => fetcher,
    signal: runtime.signal,
  });
  const state: RuntimeTelemetryState = {
    runtime,
    token,
    defaultFetcher: fetcher,
    trackingKeys: new Set(),
    localInitialization: new Map(),
    mainClient,
    metalogger,
    onAbort: () => dropState(runtime, state),
    stopped: false,
  };
  state.expireHook = () => dropState(runtime, state);
  runtime.onExpire = state.expireHook;
  runtime.signal.addEventListener("abort", state.onAbort, { once: true });
  if (runtime.signal.aborted) {
    dropState(runtime, state);
    return state;
  }
  telemetryStates.set(runtime, state);
  return state;
}

function stateFor(
  runtime: NativeRuntime,
  token: string,
  fetcher: FetchImpl | undefined,
  identity: NativeTelemetryIdentity,
): RuntimeTelemetryState {
  return telemetryStates.get(runtime) ?? createRuntimeState(runtime, token, fetcher ?? runtime.fetcher, identity);
}

function resolvedContext(
  context: NativeTelemetryContext | undefined,
  runtime: NativeRuntime,
): NativeTelemetryContext {
  const effective = context ?? createNativeTelemetryContext();
  if (effective.tier !== undefined && effective.region !== undefined) return effective;
  return {
    ...effective,
    tier: effective.tier ?? runtime.tier,
    region: effective.region ?? runtime.region,
  };
}

function enqueueEvents(
  state: RuntimeTelemetryState,
  events: readonly NativeTelemetryEvent[],
  fetcher: FetchImpl,
  callbacks?: Map<number, (delivered: boolean) => void>,
): void {
  for (const event of events) {
    const callback = callbacks?.get(event.eventCode);
    const accepted = state.mainClient.enqueueBytes(encodeTelemetryEvent(event), fetcher, callback);
    if (!accepted && callback) callback(false);
  }
}

function enqueueInitializationEvent(
  waiter: InitializationWaiter,
  trackingKey: string | undefined,
  ledger: InitializationLedger,
  code: InitializationEventCode,
  claim: InitializationClaim,
): void {
  const events = buildNativeGenerationEvents(waiter.context, waiter.identity, {
    includeTrajectory: code === 10,
    includeStateInitialization: code === 12,
  });
  const event = events.find((candidate) => candidate.eventCode === code);
  if (!event) return;
  let settled = false;
  const callback = (delivered: boolean) => {
    if (settled) return;
    settled = true;
    settleInitialization(trackingKey, ledger, code, claim, delivered);
  };
  const accepted = waiter.state.mainClient.enqueueBytes(encodeTelemetryEvent(event), waiter.fetcher, callback);
  if (!accepted) callback(false);
}

function settleInitialization(
  trackingKey: string | undefined,
  ledger: InitializationLedger,
  code: InitializationEventCode,
  claim: InitializationClaim,
  delivered: boolean,
): void {
  if (ledger.pending.get(code) !== claim) return;
  ledger.pending.delete(code);
  if (delivered) {
    ledger.delivered.add(code);
    claim.waiters.clear();
    return;
  }
  const waiters = [...claim.waiters.values()];
  claim.waiters.clear();
  for (const waiter of waiters) {
    if (waiter.state.stopped) continue;
    const fallbackClaim: InitializationClaim = { owner: waiter.state, waiters: new Map() };
    ledger.pending.set(code, fallbackClaim);
    enqueueInitializationEvent(waiter, trackingKey, ledger, code, fallbackClaim);
    return;
  }
}

/** Enqueue native events built from the actual startup/generation execution. */
export async function sendNativeTelemetry(
  token: string,
  phase: NativeTelemetryPhase,
  fetcher?: FetchImpl,
  context?: NativeTelemetryContext,
): Promise<void> {
  const runtime = nativeRuntimeFor(token);
  if (!runtime || runtime.signal.aborted) return;
  try {
    const { version } = resolveNativeClientIdentity();
    const identity = nativeIdentity(version);
    const state = stateFor(runtime, token, fetcher, identity);
    if (state.stopped) return;
    const effective = resolvedContext(context, runtime);
    const originFetcher = fetcher ?? state.defaultFetcher;
    if (phase === "startup") {
      enqueueEvents(state, buildNativeStartupEvents(effective, identity), originFetcher);
      return;
    }
    const trackingKey = trackingKeyOf(effective);
    if (trackingKey !== undefined) state.trackingKeys.add(trackingKey);
    const ledger = initializationLedgerFor(state, trackingKey, effective.trajectoryId);
    const claims = new Map<InitializationEventCode, InitializationClaim>();
    for (const code of INITIALIZATION_EVENT_CODES) {
      if (ledger.delivered.has(code)) continue;
      const existing = ledger.pending.get(code);
      if (existing && !existing.owner.stopped) {
        if (existing.owner !== state) {
          existing.waiters.set(state, { state, fetcher: originFetcher, identity, context: effective });
        }
        continue;
      }
      const claim: InitializationClaim = { owner: state, waiters: new Map() };
      if (existing) {
        for (const [waiterState, waiter] of existing.waiters) {
          if (waiterState !== state) claim.waiters.set(waiterState, waiter);
        }
        ledger.pending.delete(code);
      }
      ledger.pending.set(code, claim);
      claims.set(code, claim);
    }
    const events = buildNativeGenerationEvents(effective, identity, {
      includeTrajectory: claims.has(10),
      includeStateInitialization: claims.has(12),
    });
    const callbacks = new Map<number, (delivered: boolean) => void>();
    for (const [code, claim] of claims) {
      let settled = false;
      callbacks.set(code, (delivered) => {
        if (settled) return;
        settled = true;
        settleInitialization(trackingKey, ledger, code, claim, delivered);
      });
    }
    enqueueEvents(state, events, originFetcher, callbacks);
  } catch {
    // Telemetry is detached from discovery/generation and must not affect either.
    logger.warn("Antigravity telemetry preparation failed", { phase });
  }
}

/** Force a normal flush of queued event and report batches without stopping clients. */
export async function flushNativeTelemetry(): Promise<void> {
  const states = [...new Set(telemetryStates.values())];
  await Promise.allSettled(states.map(async (state) => {
    await state.mainClient.flush();
    await state.metalogger.flush();
  }));
}

/** Flush the final event batch and the final metalogger window, then stop. */
export async function shutdownNativeTelemetry(): Promise<void> {
  const entries = [...telemetryStates.entries()];
  telemetryStates.clear();
  const trackingKeys = new Set(entries.flatMap(([, state]) => [...state.trackingKeys]));
  try {
    await Promise.allSettled(entries.map(async ([runtime, state]) => {
      if (state.stopped) return;
      state.stopped = true;
      runtime.signal.removeEventListener("abort", state.onAbort);
      if (runtime.onExpire === state.expireHook) runtime.onExpire = undefined;
      state.metalogger.beginFinal();
      await state.mainClient.stop({ final: true });
      await state.metalogger.stop({ final: true });
    }));
  } finally {
    for (const trackingKey of trackingKeys) {
      const stillTracked = [...telemetryStates.values()].some((candidate) => candidate.trackingKeys.has(trackingKey));
      if (!stillTracked) initializationLedgersByAccount.delete(trackingKey);
    }
  }
}
