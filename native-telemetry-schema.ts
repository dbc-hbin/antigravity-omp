/**
 * Compact projection of the JetskiTelemetryExtension descriptor extracted from
 * /Users/hanbinnoh/.local/bin/agy (1.6.1, SHA-256 dac8e754...).
 * event_code = payload field number - 1 for the payload oneof.
 */
export interface NativeTelemetryPayloadSchema {
  readonly eventCode: number;
  readonly field: number;
  readonly name: string;
  readonly typeName: string;
}

export const NATIVE_TELEMETRY_PAYLOAD_FIELDS: Readonly<Record<number, NativeTelemetryPayloadSchema>> = {
  2: { eventCode: 1, field: 2, name: "cortex_execution_metadata", typeName: ".devtools.jetski.telemetry.extensions.CortexExecutionMetadata" },
  3: { eventCode: 2, field: 3, name: "cortex_generator_metadata", typeName: ".devtools.jetski.telemetry.extensions.CortexGeneratorMetadata" },
  4: { eventCode: 3, field: 4, name: "command_usage_metadata", typeName: ".devtools.jetski.telemetry.extensions.CommandUsageMetadata" },
  5: { eventCode: 4, field: 5, name: "completions_metadata", typeName: ".devtools.jetski.telemetry.extensions.CompletionsMetadata" },
  6: { eventCode: 5, field: 6, name: "analytics_event_metadata", typeName: ".devtools.jetski.telemetry.extensions.AnalyticsEventMetadata" },
  7: { eventCode: 6, field: 7, name: "feedback_metadata", typeName: ".devtools.jetski.telemetry.extensions.FeedbackMetadata" },
  8: { eventCode: 7, field: 8, name: "read_url_content_metadata", typeName: ".devtools.jetski.telemetry.proto.ReadUrlContentMetadata" },
  9: { eventCode: 8, field: 9, name: "trajectory_segment_analytics_metadata", typeName: ".devtools.jetski.telemetry.extensions.TrajectorySegmentAnalyticsMetadata" },
  10: { eventCode: 9, field: 10, name: "trajectory_segment_events_metadata", typeName: ".devtools.jetski.telemetry.extensions.TrajectorySegmentEventsMetadata" },
  11: { eventCode: 10, field: 11, name: "cortex_trajectory", typeName: ".devtools.jetski.telemetry.extensions.CortexTrajectory" },
  12: { eventCode: 11, field: 12, name: "cortex_trajectory_step", typeName: ".devtools.jetski.telemetry.extensions.CortexTrajectoryStep" },
  13: { eventCode: 12, field: 13, name: "state_initialization_data", typeName: ".devtools.jetski.telemetry.extensions.StateInitializationData" },
  14: { eventCode: 13, field: 14, name: "cortex_metrics", typeName: ".devtools.jetski.telemetry.extensions.CortexMetrics" },
  15: { eventCode: 14, field: 15, name: "error_trace_metadata", typeName: ".devtools.jetski.telemetry.extensions.ErrorTraceMetadata" },
  26: { eventCode: 25, field: 26, name: "observability_data", typeName: ".devtools.jetski.telemetry.extensions.ObservabilityData" },
  28: { eventCode: 27, field: 28, name: "battle_mode_metadata", typeName: ".devtools.jetski.telemetry.extensions.BattleModeMetadata" },
  29: { eventCode: 28, field: 29, name: "rpc_metadata", typeName: ".devtools.jetski.telemetry.extensions.RpcMetadata" },
  30: { eventCode: 29, field: 30, name: "monitor_signal", typeName: ".devtools.jetski.telemetry.extensions.MonitorSignal" },
  32: { eventCode: 31, field: 32, name: "input_completion", typeName: ".devtools.jetski.telemetry.extensions.InputCompletion" },
  33: { eventCode: 32, field: 33, name: "input_completion_feedback", typeName: ".devtools.jetski.telemetry.extensions.InputCompletionFeedback" },
  37: { eventCode: 36, field: 37, name: "remote_control_event", typeName: ".devtools.jetski.telemetry.extensions.RemoteControlEvent" },
  38: { eventCode: 37, field: 38, name: "hook_execution", typeName: ".devtools.jetski.telemetry.extensions.HookExecution" },
  39: { eventCode: 38, field: 39, name: "remote_agent_event", typeName: ".devtools.jetski.telemetry.extensions.RemoteAgentEvent" },
  40: { eventCode: 39, field: 40, name: "remote_agent_vm_event", typeName: ".devtools.jetski.telemetry.extensions.RemoteAgentVmEvent" },
  41: { eventCode: 40, field: 41, name: "trusted_cli_decision", typeName: ".devtools.jetski.telemetry.extensions.TrustedCliDecisionEvent" },
  42: { eventCode: 41, field: 42, name: "latency_profile", typeName: ".devtools.jetski.telemetry.extensions.LatencyProfile" },
  43: { eventCode: 42, field: 43, name: "sandbox_proxy_summary", typeName: ".devtools.jetski.telemetry.extensions.SandboxProxySummaryEvent" },
  44: { eventCode: 43, field: 44, name: "stained_creds_command", typeName: ".devtools.jetski.telemetry.extensions.StainedCredsCommandEvent" },
  45: { eventCode: 44, field: 45, name: "remote_client_telemetry", typeName: ".devtools.jetski.telemetry.extensions.RemoteClientTelemetry" },
};

export const NATIVE_TELEMETRY_SHARED_FIELDS: Readonly<Record<number, string>> = {
  16: "ide_name",
  17: "ide_version",
  18: "os",
  19: "arch",
  20: "hashed_gaia_id",
  22: "user_tier_id",
  23: "user_tags",
  24: "is_redacted",
  25: "region_code",
  27: "product_name",
  31: "outer_app_version",
  34: "host_identifier",
  35: "enabled_labs_features",
  36: "experiment_config",
};

export function payloadSchemaForCode(eventCode: number): NativeTelemetryPayloadSchema | undefined {
  for (const schema of Object.values(NATIVE_TELEMETRY_PAYLOAD_FIELDS)) {
    if (schema.eventCode === eventCode) return schema;
  }
  return undefined;
}
