import { expect, test } from "bun:test";
import { decodeFields, stringField, varintField } from "./native-protobuf";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import {
  buildNativeGenerationEvents,
  buildNativeStartupEvents,
  encodeTelemetryEvent,
  type NativeTelemetryIdentity,
} from "./native-telemetry-events";
import { NATIVE_TELEMETRY_PAYLOAD_FIELDS } from "./native-telemetry-schema";

const identity: NativeTelemetryIdentity = { version: "1.6.1", os: "darwin", arch: "arm64" };

function generationContext() {
  return createNativeTelemetryContext({
    accountKey: "event-builder-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    conversationId: "33333333-3333-4333-8333-333333333333",
    requestId: "agent/cascade/1/trajectory/0",
    responseId: "live-response-id",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    modelEnumNumber: 1537,
    tier: "live-tier",
    region: "KR",
    startedAt: 1_810_000_000_000,
    firstTokenAt: 1_810_000_000_123,
    endedAt: 1_810_000_000_321,
    durationMs: 321,
    firstTokenMs: 123,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    thinkingTokens: 5,
    stopReason: "stop",
  });
}

function extensionFields(event: ReturnType<typeof buildNativeGenerationEvents>[number]) {
  return decodeFields(event.sourceExtension)!;
}

function payloadField(event: ReturnType<typeof buildNativeGenerationEvents>[number]) {
  const fields = extensionFields(event);
  const schema = NATIVE_TELEMETRY_PAYLOAD_FIELDS[event.eventCode + 1];
  expect(schema).toBeDefined();
  const payload = fields.find((field) => field.field === schema!.field && field.wireType === 2);
  expect(payload).toBeDefined();
  return { fields, payload: payload!.value as Uint8Array };
}

test("builds startup analytics events from control operations that actually ran", () => {
  const context = createNativeTelemetryContext({
    accountKey: "event-builder-account",
    startedAt: 1_000,
    endedAt: 1_200,
    durationMs: 200,
    controlEvents: [
      { name: "load_code_assist_start", timeMs: 1_000 },
      { name: "load_code_assist_done", timeMs: 1_050 },
      { name: "fetch_config_start", timeMs: 1_100 },
      { name: "fetch_config_done", timeMs: 1_180 },
    ],
  });
  const events = buildNativeStartupEvents(context, identity);
  expect(events.map((event) => event.eventCode)).toEqual([5]);
  const { payload } = payloadField(events[0]!);
  const fields = decodeFields(payload)!;
  expect(stringField(fields, 1)).toBe("startup_completed");
  const rows = fields.filter((field) => field.field === 2).map((field) => decodeFields(field.value as Uint8Array)!);
  const rowMap = Object.fromEntries(rows.map((row) => [stringField(row, 1), stringField(row, 2)]));
  expect(rowMap.project_resolved_ms).toBe("50");
  expect(rowMap.duration_ms).toBe("200");
  expect(rowMap.ideVersion).toBe("1.6.1");
  expect(rowMap.machineId).toBe(context.installation.machineId);
  expect(rows.find((row) => stringField(row, 1) === "duration_ms")!.some((field) => field.field === 3 && field.wireType === 0)).toBe(true);
  expect(events.every((event) => event.sourceExtension.toString().includes("LS_BINARY_STARTUP"))).toBe(false);
  expect(events.every((event) => event.sourceExtension.toString().includes("load_code_assist_done"))).toBe(false);
});

test("builds generation events from real IDs, timing and token usage", () => {
  const context = generationContext();
  const events = buildNativeGenerationEvents(context, identity, {
    includeTrajectory: true,
    includeStateInitialization: true,
  });
  expect(events.map((event) => event.eventCode)).toEqual([10, 12, 5, 11, 2, 2, 1]);
  for (const event of events) {
    expect(extensionFields(event).map((field) => field.field)).toEqual([
      16, 17, 18, 19, 22, 24, 25, 27, event.eventCode + 1,
    ]);
    const schema = NATIVE_TELEMETRY_PAYLOAD_FIELDS[event.eventCode + 1];
    expect(schema).toBeDefined();
    expect(event.eventCode + 1).toBe(schema!.field);
  }

  const trajectory = decodeFields(payloadField(events[0]!).payload)!;
  expect(stringField(trajectory, 1)).toBe(context.trajectoryId);
  expect(stringField(trajectory, 2)).toBe(context.cascadeId);
  expect(stringField(trajectory, 7)).toBe("1.6.1");
  expect(stringField(trajectory, 8)).toBe("antigravity");
  expect(stringField(trajectory, 9)).toBe("darwin");
  const trajectoryMetadata = decodeFields(trajectory.find((field) => field.field === 6)!.value as Uint8Array)!;
  expect(stringField(trajectoryMetadata, 3)).toBe(context.stateId);
  expect(stringField(trajectoryMetadata, 6)).toBe(context.rootConversationId);
  expect(trajectoryMetadata.some((field) => field.field === 1)).toBe(false);

  const withWorkspace = buildNativeGenerationEvents(
    { ...context, workspaceUri: "file:///workspace/project" },
    identity,
    { includeTrajectory: true, includeStateInitialization: false },
  )[0]!;
  const workspaceTrajectory = decodeFields(payloadField(withWorkspace).payload)!;
  const workspaceMetadata = decodeFields(workspaceTrajectory.find((field) => field.field === 6)!.value as Uint8Array)!;
  const workspaceEntry = decodeFields(workspaceMetadata.find((field) => field.field === 1)!.value as Uint8Array)!;
  expect(stringField(workspaceEntry, 1)).toBe("file:///workspace/project");

  const state = decodeFields(payloadField(events[1]!).payload)!;
  const stateData = decodeFields(state.find((field) => field.field === 1)!.value as Uint8Array)!;
  expect(stateData.map((field) => field.field)).toEqual([1, 2, 3, 4]);
  expect(stringField(stateData, 2)).toBe(context.stateId);
  expect(stateData.some((field) => field.field === 1)).toBe(true);
  expect((stateData.find((field) => field.field === 3)!.value as Uint8Array).length).toBe(0);
  expect((stateData.find((field) => field.field === 4)!.value as Uint8Array).length).toBe(0);

  const analytics = decodeFields(payloadField(events[2]!).payload)!;
  expect(stringField(analytics, 1)).toBe("time_to_first_token");
  const analyticsRows = analytics.filter((field) => field.field === 2).map((field) => {
    const row = decodeFields(field.value as Uint8Array)!;
    return { [stringField(row, 1)!]: stringField(row, 2) };
  });
  expect(analyticsRows.find((row) => row.duration_ms === "123")).toBeDefined();
  expect(analyticsRows.find((row) => row.model === "gemini-test-high")).toBeDefined();

  const step = decodeFields(payloadField(events[3]!).payload)!;
  expect(stringField(step, 3)).toBe(context.trajectoryId);
  expect(stringField(step, 4)).toBe(context.requestTraceId);
  expect(stringField(step, 8)).toBe(context.rootConversationId);
  const stepMessage = decodeFields(step.find((field) => field.field === 1)!.value as Uint8Array)!;
  expect(varintField(stepMessage, 1)).toBe(15n);
  expect(varintField(stepMessage, 4)).toBe(3n);
  const stepMetadata = decodeFields(stepMessage.find((field) => field.field === 5)!.value as Uint8Array)!;
  const usage = decodeFields(stepMetadata.find((field) => field.field === 9)!.value as Uint8Array)!;
  expect(varintField(usage, 2)).toBe(10n);
  expect(varintField(usage, 3)).toBe(20n);
  expect(varintField(usage, 4)).toBe(4n);
  expect(varintField(usage, 5)).toBe(3n);
  expect(varintField(usage, 9)).toBe(5n);
  expect(stringField(usage, 11)).toBe("live-response-id");

  const generator = decodeFields(payloadField(events[4]!).payload)!;
  expect(stringField(generator, 1)).toBe(context.trajectoryId);
  expect(stringField(generator, 2)).toBe(context.cascadeId);
  expect(stringField(generator, 11)).toBe(context.requestTraceId);
  expect(stringField(generator, 12)).toBe("MODEL_TEST");
  expect(varintField(generator, 6)).toBe(1n);
  const generatorMetadata = decodeFields(generator.find((field) => field.field === 3)!.value as Uint8Array)!;
  expect(stringField(generatorMetadata, 4)).toBe(context.requestTraceId);
  expect(generatorMetadata.map((field) => field.field)).toEqual([2, 3, 4, 1]);
  const packedSteps = generatorMetadata.find((field) => field.field === 2)!;
  expect(packedSteps.wireType).toBe(2);
  expect(Array.from(packedSteps.value as Uint8Array)).toEqual([0]);
  const chatModel = decodeFields(generatorMetadata.find((field) => field.field === 1)!.value as Uint8Array)!;
  expect(varintField(chatModel, 3)).toBe(1537n);
  expect(stringField(chatModel, 19)).toBe("gemini-test-high");
  expect(stringField(chatModel, 21)).toBe("Gemini Test (High)");
  const incremental = decodeFields(payloadField(events[5]!).payload)!;
  expect(varintField(incremental, 6)).toBe(0n);

  const execution = decodeFields(payloadField(events[6]!).payload)!;
  expect(stringField(execution, 2)).toBe(context.requestTraceId);
  expect(stringField(execution, 3)).toBe(context.cascadeId);
  expect(stringField(execution, 4)).toBe(context.trajectoryId);
  expect(varintField(execution, 9)).toBe(4n);

  const raw = Buffer.concat(events.map((event) => Buffer.from(encodeTelemetryEvent(event)))).toString("latin1");
  expect(raw).toContain(context.trajectoryId);
  expect(raw).toContain("live-response-id");
  expect(raw).toContain("gemini-test-high");
  expect(raw).toContain("MODEL_TEST");
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(raw).not.toContain("MODEL_PLACEHOLDER_M532");
  expect(raw).not.toContain("post_invocation");
});

test("omits one-time trajectory and state events on subsequent generations", () => {
  const context = generationContext();
  const events = buildNativeGenerationEvents(context, identity, {
    includeTrajectory: false,
    includeStateInitialization: false,
  });
  expect(events.map((event) => event.eventCode)).toEqual([5, 11, 2, 2, 1]);
});
