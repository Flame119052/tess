import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const TESS_RUNTIME_STATUS_PATH = "/api/tess/runtime/status";
export const TESS_RUNTIME_TURN_PATH = "/api/tess/runtime/turn";
export const TESS_RUNTIME_CONFIRM_PATH = "/api/tess/runtime/confirm";
export const TESS_RUNTIME_ABORT_PATH = "/api/tess/runtime/abort";
export const TESS_RUNTIME_RESET_PATH = "/api/tess/runtime/reset";
export const TESS_RUNTIME_TRACES_PATH = "/api/tess/runtime/traces";

export const DEFAULT_TESS_SESSION_ID = "default";
const DEFAULT_TESS_MAX_TOOL_STEPS = 8;

export const TessRuntimeProviderMode = Schema.Literals(["openai-compatible", "anthropic"]);
export type TessRuntimeProviderMode = typeof TessRuntimeProviderMode.Type;

export const TessToolRiskLevel = Schema.Literals(["read", "reversible", "destructive"]);
export type TessToolRiskLevel = typeof TessToolRiskLevel.Type;

export const TessTurnOutcome = Schema.Literals(["completed", "aborted", "denied", "error"]);
export type TessTurnOutcome = typeof TessTurnOutcome.Type;

export const TessRuntimeMaxToolSteps = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 20 }),
);
export type TessRuntimeMaxToolSteps = typeof TessRuntimeMaxToolSteps.Type;

export const TessRuntimeConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  providerMode: TessRuntimeProviderMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("openai-compatible" as const)),
  ),
  baseUrl: Schema.String.check(Schema.isMaxLength(2048)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  apiKey: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({ settingsSecret: true }),
  ),
  model: Schema.String.check(Schema.isMaxLength(200)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  fastModel: Schema.String.check(Schema.isMaxLength(200)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  systemPromptOverride: Schema.String.check(Schema.isMaxLength(16_000)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  maxToolSteps: TessRuntimeMaxToolSteps.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_MAX_TOOL_STEPS)),
  ),
});
export type TessRuntimeConfig = typeof TessRuntimeConfig.Type;

export const DEFAULT_TESS_RUNTIME_CONFIG: TessRuntimeConfig = Schema.decodeSync(TessRuntimeConfig)(
  {},
);

export const TessRuntimeConfigPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  providerMode: Schema.optionalKey(TessRuntimeProviderMode),
  baseUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  apiKey: Schema.optionalKey(SettingsSecretValue),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  fastModel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  systemPromptOverride: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  maxToolSteps: Schema.optionalKey(TessRuntimeMaxToolSteps),
});
export type TessRuntimeConfigPatch = typeof TessRuntimeConfigPatch.Type;

export const TessTurnTimingMetrics = Schema.Struct({
  startedAt: Schema.String,
  firstTokenMs: Schema.NullOr(Schema.Finite),
  firstSentenceMs: Schema.NullOr(Schema.Finite),
  totalMs: Schema.Finite,
});
export type TessTurnTimingMetrics = typeof TessTurnTimingMetrics.Type;

export const TessPendingConfirmation = Schema.Struct({
  confirmationId: TrimmedNonEmptyString,
  turnId: TrimmedNonEmptyString,
  callId: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  argumentsJson: Schema.String,
  summary: Schema.String,
  createdAt: Schema.String,
});
export type TessPendingConfirmation = typeof TessPendingConfirmation.Type;

export const TessRuntimeTurnRequest = Schema.Struct({
  input: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  emotionCue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  modelOverride: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  preferFast: Schema.optionalKey(Schema.Boolean),
});
export type TessRuntimeTurnRequest = typeof TessRuntimeTurnRequest.Type;

export const TessRuntimeConfirmRequest = Schema.Struct({
  confirmationId: TrimmedNonEmptyString,
  approved: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessRuntimeConfirmRequest = typeof TessRuntimeConfirmRequest.Type;

export const TessRuntimeConfirmResponse = Schema.Struct({
  resolved: Schema.Boolean,
});
export type TessRuntimeConfirmResponse = typeof TessRuntimeConfirmResponse.Type;

export const TessRuntimeAbortRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  turnId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type TessRuntimeAbortRequest = typeof TessRuntimeAbortRequest.Type;

export const TessRuntimeAbortResponse = Schema.Struct({
  aborted: Schema.Boolean,
});
export type TessRuntimeAbortResponse = typeof TessRuntimeAbortResponse.Type;

export const TessRuntimeResetRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
});
export type TessRuntimeResetRequest = typeof TessRuntimeResetRequest.Type;

export const TessRuntimeResetResponse = Schema.Struct({
  cleared: Schema.Boolean,
});
export type TessRuntimeResetResponse = typeof TessRuntimeResetResponse.Type;

export const TessRuntimeStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("delta"),
    turnId: Schema.String,
    text: Schema.String,
    reasoning: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("sentence"),
    turnId: Schema.String,
    index: Schema.Int,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("tool_call"),
    turnId: Schema.String,
    callId: Schema.String,
    name: Schema.String,
    argumentsJson: Schema.String,
    riskLevel: TessToolRiskLevel,
  }),
  Schema.Struct({
    type: Schema.Literal("tool_result"),
    turnId: Schema.String,
    callId: Schema.String,
    name: Schema.String,
    output: Schema.String,
    isError: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("confirmation_required"),
    turnId: Schema.String,
    confirmationId: Schema.String,
    callId: Schema.String,
    toolName: Schema.String,
    argumentsJson: Schema.String,
    summary: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("done"),
    turnId: Schema.String,
    text: Schema.String,
    model: Schema.String,
    outcome: TessTurnOutcome,
    metrics: TessTurnTimingMetrics,
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    turnId: Schema.String,
    code: Schema.String,
    message: Schema.String,
  }),
]);
export type TessRuntimeStreamEvent = typeof TessRuntimeStreamEvent.Type;

export const TessTraceToolCall = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("function"),
  function: Schema.Struct({
    name: Schema.String,
    arguments: Schema.String,
  }),
});
export type TessTraceToolCall = typeof TessTraceToolCall.Type;

/** OpenAI chat JSONL message shape matching tess-voice-lab/traces.py for SFT and skill distillation. */
export const TessTraceMessage = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("user"),
    content: Schema.String,
  }),
  Schema.Struct({
    role: Schema.Literal("assistant"),
    content: Schema.String,
    reasoning_content: Schema.optionalKey(Schema.String),
    tool_calls: Schema.optionalKey(Schema.Array(TessTraceToolCall)),
  }),
  Schema.Struct({
    role: Schema.Literal("tool"),
    tool_call_id: Schema.String,
    content: Schema.String,
    name: Schema.optionalKey(Schema.String),
    is_error: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type TessTraceMessage = typeof TessTraceMessage.Type;

export const TessTraceToolDefinition = Schema.Struct({
  type: Schema.Literal("function"),
  function: Schema.Struct({
    name: Schema.String,
  }),
});
export type TessTraceToolDefinition = typeof TessTraceToolDefinition.Type;

export const TessTurnTraceMeta = Schema.Struct({
  thread_id: Schema.String,
  title: Schema.String,
  run_id: Schema.String,
  provider_instance: Schema.String,
  label: Schema.NullOr(Schema.Literals(["good", "bad"])),
  model: Schema.String,
  outcome: TessTurnOutcome,
  started_at: Schema.String,
  first_token_ms: Schema.NullOr(Schema.Finite),
  first_sentence_ms: Schema.NullOr(Schema.Finite),
  total_ms: Schema.Finite,
});
export type TessTurnTraceMeta = typeof TessTurnTraceMeta.Type;

export const TessTurnTrace = Schema.Struct({
  messages: Schema.Array(TessTraceMessage),
  tools: Schema.Array(TessTraceToolDefinition),
  meta: TessTurnTraceMeta,
});
export type TessTurnTrace = typeof TessTurnTrace.Type;

export const TessConversationSnapshot = Schema.Struct({
  sessionId: Schema.String,
  messages: Schema.Array(TessTraceMessage),
  updatedAt: Schema.String,
});
export type TessConversationSnapshot = typeof TessConversationSnapshot.Type;

export const TessRuntimeStatus = Schema.Struct({
  enabled: Schema.Boolean,
  configured: Schema.Boolean,
  providerMode: TessRuntimeProviderMode,
  model: Schema.String,
  fastModel: Schema.String,
  activeTurnId: Schema.NullOr(Schema.String),
  messageCount: Schema.Int,
  toolNames: Schema.Array(Schema.String),
  pendingConfirmations: Schema.Array(TessPendingConfirmation),
});
export type TessRuntimeStatus = typeof TessRuntimeStatus.Type;

export const TessRuntimeTracesResponse = Schema.Struct({
  traces: Schema.Array(TessTurnTrace),
});
export type TessRuntimeTracesResponse = typeof TessRuntimeTracesResponse.Type;
