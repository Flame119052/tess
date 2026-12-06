import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SpeechModelUnloadTimeout } from "./speech.ts";
import { TtsOutputTierId } from "./modelRegistry.ts";

export const TtsModelId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160));
export type TtsModelId = typeof TtsModelId.Type;

export const TtsVoiceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
export type TtsVoiceId = typeof TtsVoiceId.Type;

export const TtsEngineKind = Schema.Literals([
  "kokoro-onnx",
  "kitten-onnx",
  "system",
  "chatterbox-nano-mlx",
  "qwen3-tts-mlx",
]);
export type TtsEngineKind = typeof TtsEngineKind.Type;

export const TtsModelState = Schema.Literals([
  "downloadable",
  "downloading",
  "verifying",
  "installed",
]);
export type TtsModelState = typeof TtsModelState.Type;

export const TtsSpeechDirection = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(280),
);
export type TtsSpeechDirection = typeof TtsSpeechDirection.Type;

export const TTS_EVENTS_PATH = "/api/voice/tts/events";

export const TtsRate = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0.5, maximum: 2.0 }),
);
export type TtsRate = typeof TtsRate.Type;

export const WakeWordSensitivity = Schema.Literals(["low", "balanced", "high"]);
export type WakeWordSensitivity = typeof WakeWordSensitivity.Type;

/** What calibration learned about one person's voice: how STT hears "Tess" and their mic gate. */
export const TessVoiceProfile = Schema.Struct({
  wakeAliases: Schema.Array(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  ).check(Schema.isMaxLength(12)),
  speechGate: Schema.Number.check(
    Schema.isFinite(),
    Schema.isBetween({ minimum: 0.005, maximum: 0.5 }),
  ),
  calibratedAt: Schema.String,
});
export type TessVoiceProfile = typeof TessVoiceProfile.Type;

export const TtsVoicePreset = Schema.Struct({
  id: TtsVoiceId,
  name: Schema.String,
  accent: Schema.String,
  gender: Schema.Literals(["female", "male", "neutral"]),
  engine: TtsEngineKind,
});
export type TtsVoicePreset = typeof TtsVoicePreset.Type;

export const EnvironmentTtsModel = Schema.Struct({
  id: TtsModelId,
  name: Schema.String,
  description: Schema.String,
  engine: TtsEngineKind,
  size: Schema.Finite,
  estimatedRssMb: Schema.Finite,
  recommended: Schema.Boolean,
  active: Schema.Boolean,
  state: TtsModelState,
  downloaded: Schema.optionalKey(Schema.Finite),
  linkedFrom: Schema.optionalKey(Schema.String),
  voices: Schema.Array(TtsVoicePreset),
});
export type EnvironmentTtsModel = typeof EnvironmentTtsModel.Type;

export const EnvironmentTtsModels = Schema.Struct({
  models: Schema.Array(EnvironmentTtsModel),
});
export type EnvironmentTtsModels = typeof EnvironmentTtsModels.Type;

export const EnvironmentTtsModelDownload = Schema.Struct({
  ...EnvironmentTtsModels.fields,
  cancelled: Schema.optionalKey(Schema.Boolean),
});
export type EnvironmentTtsModelDownload = typeof EnvironmentTtsModelDownload.Type;

export const EnvironmentTtsModelRequest = Schema.Struct({
  modelId: TtsModelId,
});

export const VOICE_MEMORY_BUDGET_BYTES = 1_024 * 1_024 * 1_024;
export const VOICE_MEMORY_SOFT_LIMIT_BYTES = 960 * 1_024 * 1_024;

export const VoiceMemoryTelemetry = Schema.Struct({
  sttRssBytes: Schema.Finite,
  vadRssBytes: Schema.Finite,
  ttsRssBytes: Schema.Finite,
  /** The sidecar's whole process tree: the engine plus its helpers. */
  sidecarRssBytes: Schema.Finite.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  totalRssBytes: Schema.Finite,
  budgetBytes: Schema.Finite,
  sttLoaded: Schema.Boolean,
  vadLoaded: Schema.Boolean,
  ttsLoaded: Schema.Boolean,
  sidecarLoaded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  underBudget: Schema.Boolean,
});
export type VoiceMemoryTelemetry = typeof VoiceMemoryTelemetry.Type;

export const EnvironmentTtsState = Schema.Literals(["missing-model", "ready", "synthesizing"]);
export type EnvironmentTtsState = typeof EnvironmentTtsState.Type;

export const EnvironmentTtsStatus = Schema.Union([
  Schema.Struct({
    supported: Schema.Literal(false),
    reason: Schema.String,
  }),
  Schema.Struct({
    supported: Schema.Literal(true),
    state: EnvironmentTtsState,
    engine: TtsEngineKind,
    modelId: TtsModelId,
    model: Schema.String,
    voiceId: TtsVoiceId,
    rate: TtsRate,
    modelUnloadTimeout: SpeechModelUnloadTimeout,
    directionEnabled: Schema.Boolean,
    voices: Schema.Array(TtsVoicePreset),
    systemFallbackAvailable: Schema.Boolean,
    memory: VoiceMemoryTelemetry,
  }),
]);
export type EnvironmentTtsStatus = typeof EnvironmentTtsStatus.Type;

export const EnvironmentTtsEvent = Schema.Struct({
  type: Schema.Literal("state"),
  reason: Schema.Literals(["snapshot", "model_selected", "settings_updated"]),
  status: EnvironmentTtsStatus,
});
export type EnvironmentTtsEvent = typeof EnvironmentTtsEvent.Type;

/** The single `tts_output` request contract. Tier is data-driven; clients do not name engines. */
export const EnvironmentTtsSynthesizeRequest = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
  tierId: Schema.optionalKey(TtsOutputTierId),
  voiceId: Schema.optionalKey(TtsVoiceId),
  rate: Schema.optionalKey(TtsRate),
  modelId: Schema.optionalKey(TtsModelId),
  direction: Schema.optionalKey(TtsSpeechDirection),
});
export type EnvironmentTtsSynthesizeRequest = typeof EnvironmentTtsSynthesizeRequest.Type;

export const ENVIRONMENT_TTS_STREAM_PATH = "/api/voice/tts/synthesize/stream";
export const ENVIRONMENT_TTS_STREAM_SAMPLE_RATE = 24_000;
/** Raw signed PCM16, little-endian, mono. HTTP chunk boundaries may split samples. */
export const ENVIRONMENT_TTS_STREAM_CONTENT_TYPE = "application/octet-stream";

export const EnvironmentTtsSettingsUpdateRequest = Schema.Struct({
  voiceId: Schema.optionalKey(TtsVoiceId),
  rate: Schema.optionalKey(TtsRate),
  unloadTimeout: Schema.optionalKey(SpeechModelUnloadTimeout),
  directionEnabled: Schema.optionalKey(Schema.Boolean),
});
export type EnvironmentTtsSettingsUpdateRequest = typeof EnvironmentTtsSettingsUpdateRequest.Type;

export const EnvironmentSpeechVadResult = Schema.Struct({
  hasSpeech: Schema.Boolean,
  maxProbability: Schema.Finite,
  speechFrames: Schema.Int,
  totalFrames: Schema.Int,
});
export type EnvironmentSpeechVadResult = typeof EnvironmentSpeechVadResult.Type;

export const DEFAULT_TTS_MODEL_ID: TtsModelId = "onnx-community/Kokoro-82M-v1.0-ONNX:q8f16";
export const DEFAULT_TTS_VOICE_ID: TtsVoiceId = "af_heart";
export const DEFAULT_TTS_RATE: TtsRate = 1.0;
export const DEFAULT_TTS_UNLOAD_TIMEOUT: SpeechModelUnloadTimeout = "min_2";

export const TtsRateWithDefault = TtsRate.pipe(
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_TTS_RATE)),
);
