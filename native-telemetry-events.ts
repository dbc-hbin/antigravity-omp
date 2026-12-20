import {
  concatBytes,
  duration,
  encodeVarint,
  fieldBytes,
  fieldString,
  fieldVarint,
  timestamp,
} from "./native-protobuf";
import type { NativeTelemetryContext } from "./native-telemetry-context";
import {
  NATIVE_TELEMETRY_PAYLOAD_FIELDS,
  type NativeTelemetryPayloadSchema,
} from "./native-telemetry-schema";

export interface NativeTelemetryIdentity {
  readonly version: string;
  readonly os: string;
  readonly arch: string;
}

export interface NativeTelemetryEvent {
  readonly eventCode: number;
  readonly timestampMs: number;
  readonly sourceExtension: Uint8Array<ArrayBuffer>;
}

export interface NativeGenerationEventOptions {
  readonly includeTrajectory?: boolean | undefined;
  readonly includeStateInitialization?: boolean | undefined;
}

interface ExtraMetadataRow {
  readonly key: string;
  readonly value: string;
  readonly numeric?: number | undefined;
}

function payload(field: number): NativeTelemetryPayloadSchema {
  const schema = NATIVE_TELEMETRY_PAYLOAD_FIELDS[field];
  if (!schema) throw new Error(`Unknown native telemetry payload field ${field}`);
  return schema;
}

function sourceExtension(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
  payloadField: number,
  payloadBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    fieldString(16, "antigravity"),
    fieldString(17, identity.version),
    fieldString(18, identity.os),
    fieldString(19, identity.arch),
    fieldString(22, context.tier ?? ""),
    fieldVarint(24, 1),
    fieldString(25, context.region ?? ""),
    fieldString(27, "cli"),
    fieldBytes(payloadField, payloadBytes),
  );
}

function event(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
  payloadField: number,
  payloadBytes: Uint8Array,
  timestampMs: number,
): NativeTelemetryEvent {
  return {
    eventCode: payload(payloadField).eventCode,
    timestampMs,
    sourceExtension: sourceExtension(context, identity, payloadField, payloadBytes),
  };
}

function extraMetadata(rows: readonly ExtraMetadataRow[]): Uint8Array<ArrayBuffer>[] {
  return rows.map(({ key, value, numeric }) =>
    fieldBytes(2, concatBytes(
      fieldString(1, key),
      fieldString(2, value),
      ...(numeric === undefined ? [] : [fieldVarint(3, numeric)]),
    )));
}

function analyticsMetadata(eventType: string, rows: readonly ExtraMetadataRow[]): Uint8Array<ArrayBuffer> {
  return concatBytes(fieldString(1, eventType), ...extraMetadata(rows));
}

function startupRows(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
  projectResolvedMs: number | undefined,
): ExtraMetadataRow[] {
  const duration = Math.max(0, Math.trunc(context.durationMs));
  const rows: ExtraMetadataRow[] = [];
  if (projectResolvedMs !== undefined) {
    const resolved = Math.max(0, Math.trunc(projectResolvedMs));
    rows.push({ key: "project_resolved_ms", value: String(resolved), numeric: resolved });
  }
  rows.push(
    { key: "ideVersion", value: identity.version },
    { key: "ideName", value: "antigravity" },
    { key: "duration_ms", value: String(duration), numeric: duration },
    { key: "executionMode", value: "headless" },
    { key: "surface", value: "cli" },
    { key: "subclientType", value: "cli" },
    { key: "os", value: identity.os },
    { key: "machineId", value: context.installation.machineId },
    { key: "environmentType", value: "" },
  );
  return rows;
}

function modelEnumNumber(context: NativeTelemetryContext): number | undefined {
  if (context.modelEnumNumber !== undefined) return context.modelEnumNumber;
  const placeholder = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(context.modelEnum);
  if (placeholder) return 1000 + Number(placeholder[1]);
  return undefined;
}

function plannerConfig(context: NativeTelemetryContext): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const model = modelEnumNumber(context);
  if (model !== undefined) parts.push(fieldVarint(1, model));
  if (context.model) parts.push(fieldString(28, context.model));
  return concatBytes(...parts);
}

function modelUsageMetadata(context: NativeTelemetryContext): Uint8Array<ArrayBuffer> | undefined {
  const parts: Uint8Array[] = [];
  if (context.inputTokens !== undefined) parts.push(fieldVarint(2, context.inputTokens));
  if (context.outputTokens !== undefined) parts.push(fieldVarint(3, context.outputTokens));
  if (context.cacheWriteTokens !== undefined) parts.push(fieldVarint(4, context.cacheWriteTokens));
  if (context.cacheReadTokens !== undefined) parts.push(fieldVarint(5, context.cacheReadTokens));
  if (context.responseId) parts.push(fieldString(7, context.responseId));
  if (context.thinkingTokens !== undefined) parts.push(fieldVarint(9, context.thinkingTokens));
  if (context.responseId) parts.push(fieldString(11, context.responseId));
  if (context.tier) parts.push(fieldString(13, context.tier));
  if (parts.length === 0) return undefined;
  return concatBytes(...parts);
}

function executionId(context: NativeTelemetryContext): string {
  return context.requestTraceId;
}

function stopReasonValue(stopReason: string | undefined): number | undefined {
  switch ((stopReason ?? "").toLowerCase()) {
    case "stop":
      return 2;
    case "length":
    case "max_tokens":
      return 3;
    case "tooluse":
    case "tool_use":
    case "function_call":
      return 10;
    case "content_filter":
      return 11;
    case "error":
      return 13;
    case "aborted":
    case "cancelled":
      return 16;
    default:
      return undefined;
  }
}

function terminationReason(context: NativeTelemetryContext): number {
  if (context.outcome === "error") return 1;
  if (context.outcome === "cancelled") return 2;
  switch ((context.stopReason ?? "").toLowerCase()) {
    case "length":
    case "max_tokens":
      return 3;
    case "tooluse":
    case "tool_use":
    case "function_call":
      return 12;
    default:
      return 4;
  }
}

function workspaceUri(context: NativeTelemetryContext): string | undefined {
  return context.workspaceUri || undefined;
}

function trajectoryPayload(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
): Uint8Array<ArrayBuffer> {
  const metadata: Uint8Array[] = [];
  const uri = workspaceUri(context);
  if (uri) metadata.push(fieldBytes(1, fieldString(1, uri)));
  metadata.push(fieldBytes(2, timestamp(context.startedAt)));
  metadata.push(fieldString(3, context.stateId));
  if (context.parentConversationId) metadata.push(fieldString(5, context.parentConversationId));
  metadata.push(fieldString(6, context.rootConversationId));
  return concatBytes(
    fieldString(1, context.trajectoryId),
    fieldString(2, context.cascadeId),
    fieldVarint(3, 4),
    fieldVarint(4, 17),
    fieldBytes(6, concatBytes(...metadata)),
    fieldString(7, identity.version),
    fieldString(8, "antigravity"),
    fieldString(9, identity.os),
  );
}

function stateInitializationPayload(context: NativeTelemetryContext): Uint8Array<ArrayBuffer> {
  const state = concatBytes(
    fieldBytes(1, timestamp(context.startedAt)),
    fieldString(2, context.stateId),
    fieldBytes(3, new Uint8Array()),
    fieldBytes(4, new Uint8Array()),
  );
  return fieldBytes(1, state);
}

function stepPayload(context: NativeTelemetryContext): Uint8Array<ArrayBuffer> {
  const metadataParts: Uint8Array[] = [
    fieldBytes(1, timestamp(context.startedAt)),
    fieldVarint(3, 2),
    fieldBytes(6, timestamp(context.firstTokenAt ?? context.endedAt)),
    fieldBytes(7, timestamp(context.endedAt)),
    fieldBytes(8, timestamp(context.endedAt)),
  ];
  const usage = modelUsageMetadata(context);
  if (usage) metadataParts.push(fieldBytes(9, usage));
  const model = modelEnumNumber(context);
  if (model !== undefined) metadataParts.push(fieldVarint(11, model));
  metadataParts.push(fieldString(12, executionId(context)));
  metadataParts.push(fieldBytes(20, concatBytes(
    fieldString(1, context.trajectoryId),
    fieldVarint(2, 0),
    fieldVarint(3, 0),
    fieldString(4, context.cascadeId),
  )));
  metadataParts.push(fieldBytes(32, timestamp(context.startedAt)));
  if (context.responseId) metadataParts.push(fieldString(35, context.responseId));

  const responseParts: Uint8Array[] = [];
  if (context.responseId) responseParts.push(fieldString(6, context.responseId));
  const stopReason = stopReasonValue(context.stopReason);
  if (stopReason !== undefined) responseParts.push(fieldVarint(12, stopReason));
  if (context.responseId) responseParts.push(fieldString(15, context.responseId));
  const plannerResponse = responseParts.length ? fieldBytes(20, concatBytes(...responseParts)) : new Uint8Array();

  const stepStatus = context.outcome === "success" ? 3 : context.outcome === "cancelled" ? 6 : 7;
  const step = concatBytes(
    fieldVarint(1, 15),
    fieldVarint(4, stepStatus),
    fieldBytes(5, concatBytes(...metadataParts)),
    plannerResponse,
  );
  const reference = concatBytes(
    fieldString(1, context.trajectoryId),
    fieldVarint(2, 0),
    fieldVarint(3, 4),
    fieldVarint(4, 15),
    fieldString(6, context.conversationId),
  );
  return concatBytes(
    fieldBytes(1, step),
    fieldBytes(2, reference),
    fieldString(3, context.trajectoryId),
    fieldString(4, executionId(context)),
    fieldVarint(5, 0),
    fieldString(8, context.rootConversationId),
  );
}

function generatorMetadataPayload(context: NativeTelemetryContext, isFull: boolean): Uint8Array<ArrayBuffer> {
  const chatModelParts: Uint8Array[] = [];
  const model = modelEnumNumber(context);
  if (model !== undefined) chatModelParts.push(fieldVarint(3, model));
  const usage = modelUsageMetadata(context);
  if (usage) chatModelParts.push(fieldBytes(4, usage));
  if (context.firstTokenMs !== undefined) chatModelParts.push(fieldBytes(11, duration(context.firstTokenMs)));
  if (context.firstTokenMs !== undefined && context.durationMs >= context.firstTokenMs) {
    chatModelParts.push(fieldBytes(12, duration(context.durationMs - context.firstTokenMs)));
  }
  if (context.model) {
    chatModelParts.push(fieldString(19, context.model));
    chatModelParts.push(fieldString(22, context.model));
  }
  if (context.modelName) chatModelParts.push(fieldString(21, context.modelName));

  const planner = plannerConfig(context);
  const generatorParts: Uint8Array[] = [
    fieldBytes(2, encodeVarint(0)),
    ...(planner.length ? [fieldBytes(3, planner)] : []),
    fieldString(4, executionId(context)),
    ...(chatModelParts.length ? [fieldBytes(1, concatBytes(...chatModelParts))] : []),
    ...(context.outcome === "error" ? [fieldString(5, "generation_error")] : []),
  ];

  return concatBytes(
    fieldString(1, context.trajectoryId),
    fieldString(2, context.cascadeId),
    fieldBytes(3, concatBytes(...generatorParts)),
    fieldVarint(4, 0),
    fieldVarint(5, -1),
    fieldVarint(6, isFull ? 1 : 0),
    fieldString(11, executionId(context)),
    context.modelEnum ? fieldString(12, context.modelEnum) : new Uint8Array(),
  );
}

function executionMetadataPayload(context: NativeTelemetryContext): Uint8Array<ArrayBuffer> {
  const reason = terminationReason(context);
  const planner = plannerConfig(context);
  const cascadeConfig = planner.length ? fieldBytes(1, planner) : new Uint8Array();
  const executor = concatBytes(
    fieldVarint(1, reason),
    fieldVarint(2, 1),
    fieldVarint(3, 0),
    fieldString(9, executionId(context)),
  );
  return concatBytes(
    fieldString(2, executionId(context)),
    fieldString(3, context.cascadeId),
    fieldString(4, context.trajectoryId),
    ...(cascadeConfig.length ? [fieldBytes(7, cascadeConfig)] : []),
    fieldVarint(9, reason),
    fieldBytes(10, executor),
  );
}

/** Build native startup analytics from operations that actually ran. */
export function buildNativeStartupEvents(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
): NativeTelemetryEvent[] {
  let projectStart: number | undefined;
  let projectResolvedMs: number | undefined;
  for (const entry of context.controlEvents ?? []) {
    if (entry.name === "load_code_assist_start") projectStart = entry.timeMs;
    if (entry.name === "load_code_assist_done" && projectStart !== undefined) {
      projectResolvedMs = Math.max(0, entry.timeMs - projectStart);
    }
  }
  const rows = startupRows(context, identity, projectResolvedMs);
  return [event(context, identity, 6, analyticsMetadata("startup_completed", rows), context.endedAt)];
}

/** Build native generation events from the actual completed execution context. */
export function buildNativeGenerationEvents(
  context: NativeTelemetryContext,
  identity: NativeTelemetryIdentity,
  options: NativeGenerationEventOptions = {},
): NativeTelemetryEvent[] {
  const events: NativeTelemetryEvent[] = [];
  if (options.includeTrajectory) {
    events.push(event(context, identity, 11, trajectoryPayload(context, identity), context.startedAt));
  }
  if (options.includeStateInitialization) {
    events.push(event(context, identity, 13, stateInitializationPayload(context), context.startedAt));
  }
  if (context.firstTokenMs !== undefined) {
    const durationMs = Math.max(0, Math.round(context.firstTokenMs));
    const rows: ExtraMetadataRow[] = [
      { key: "executionMode", value: "headless" },
      { key: "model", value: context.model },
      { key: "ideVersion", value: identity.version },
      { key: "ideName", value: "antigravity" },
      { key: "machineId", value: context.installation.machineId },
      { key: "environmentType", value: "" },
      { key: "surface", value: "cli" },
      { key: "duration_ms", value: String(durationMs), numeric: durationMs },
      { key: "os", value: identity.os },
      { key: "subclientType", value: "cli" },
    ];
    events.push(event(
      context,
      identity,
      6,
      analyticsMetadata("time_to_first_token", rows),
      context.firstTokenAt ?? context.endedAt,
    ));
  }
  events.push(event(context, identity, 12, stepPayload(context), context.endedAt));
  events.push(event(context, identity, 3, generatorMetadataPayload(context, true), context.endedAt));
  events.push(event(context, identity, 3, generatorMetadataPayload(context, false), context.endedAt));
  events.push(event(context, identity, 2, executionMetadataPayload(context), context.endedAt));
  return events;
}

export function encodeTelemetryEvent(event: NativeTelemetryEvent): Uint8Array<ArrayBuffer> {
  return concatBytes(
    fieldVarint(1, event.timestampMs),
    fieldBytes(6, event.sourceExtension),
    fieldVarint(11, event.eventCode),
  );
}
