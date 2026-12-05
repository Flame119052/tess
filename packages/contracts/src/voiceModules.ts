import * as Schema from "effect/Schema";
import { TrimmedString } from "./baseSchemas.ts";

export const WAKE_WORD_STREAM_PATH = "/ws/voice/wake";
export const WAKE_WORD_STREAM_MAX_CHUNK_BYTES = 256 * 1024;
export const WAKE_WORD_MAX_OPTIONS_BYTES = 4 * 1024;
export const VOICE_PROFILE_EVENTS_PATH = "/api/voice/profiles/events";

export const WakeBackend = Schema.Literals(["openwakeword_onnx", "stt_regex_fallback"]);
export type WakeBackend = typeof WakeBackend.Type;

export const WakeModelState = Schema.Literals([
  "unconfigured",
  "missing",
  "ready",
  "dependency_missing",
  "error",
]);
export type WakeModelState = typeof WakeModelState.Type;

export const TessWakeModelSettings = Schema.Struct({
  modelPath: TrimmedString,
  threshold: Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 0.99 })),
  minConsecutiveFrames: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  cooldownMs: Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 10_000 })),
  recordingEnabled: Schema.Boolean,
});
export type TessWakeModelSettings = typeof TessWakeModelSettings.Type;

export const DEFAULT_TESS_WAKE_MODEL_SETTINGS: TessWakeModelSettings = {
  modelPath: "",
  threshold: 0.5,
  minConsecutiveFrames: 2,
  cooldownMs: 1_500,
  recordingEnabled: false,
};

export const TessWakeModelSettingsPatch = Schema.Struct({
  modelPath: Schema.optionalKey(TrimmedString),
  threshold: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 0.99 })),
  ),
  minConsecutiveFrames: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  ),
  cooldownMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 10_000 })),
  ),
  recordingEnabled: Schema.optionalKey(Schema.Boolean),
});
export type TessWakeModelSettingsPatch = typeof TessWakeModelSettingsPatch.Type;

export const EnvironmentWakeStatus = Schema.Struct({
  settings: TessWakeModelSettings,
  activeBackend: WakeBackend,
  modelState: WakeModelState,
  sidecarRunning: Schema.Boolean,
  lastError: Schema.NullOr(Schema.String),
  savedWakeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type EnvironmentWakeStatus = typeof EnvironmentWakeStatus.Type;

export const WakeWordStreamCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start") }),
  Schema.Struct({ type: Schema.Literal("finish") }),
]);
export type WakeWordStreamCommand = typeof WakeWordStreamCommand.Type;

export const WakeWordStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    activeBackend: WakeBackend,
    modelState: WakeModelState,
  }),
  Schema.Struct({
    type: Schema.Literal("score"),
    score: Schema.Finite,
    threshold: Schema.Finite,
    frameIndex: Schema.Int,
    backend: WakeBackend,
    detected: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("wake"),
    score: Schema.Finite,
    frameIndex: Schema.Int,
    backend: WakeBackend,
    triggeredAtMs: Schema.Finite,
  }),
  Schema.Struct({ type: Schema.Literal("finished") }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
export type WakeWordStreamEvent = typeof WakeWordStreamEvent.Type;

export class VoiceModuleError extends Schema.TaggedError<VoiceModuleError>()(
  "VoiceModuleError",
  {
    module: Schema.Literals([
      "wake",
      "personal_stt",
      "speaker",
      "voice_profiles",
      "prosody",
      "failover",
      "expressive",
      "engine",
    ]),
    reason: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return `Voice module ${this.module} failed (${this.reason})${this.detail ? `: ${this.detail}` : "."}`;
  }
}

export const VoiceToneLabel = Schema.Literals([
  "neutral",
  "flat_deadpan",
  "animated",
  "urgent_tense",
  "quiet_tired",
  "questioning",
]);
export type VoiceToneLabel = typeof VoiceToneLabel.Type;

export const VoiceAffectFeatures = Schema.Struct({
  durationSec: Schema.Finite,
  speechDurationSec: Schema.Finite,
  speechRatio: Schema.Finite,
  leadingSilenceMs: Schema.Finite,
  pauseCount: Schema.Int,
  longestPauseMs: Schema.Finite,
  rmsDb: Schema.Finite,
  energyRangeDb: Schema.Finite,
  pitchMedianHz: Schema.NullOr(Schema.Finite),
  pitchRangeSemitones: Schema.Finite,
  pitchSlopeSemitonesPerSec: Schema.Finite,
  voicedFrameRatio: Schema.Finite,
  estimatedSyllablesPerSec: Schema.Finite,
  lengtheningIndex: Schema.Finite,
});
export type VoiceAffectFeatures = typeof VoiceAffectFeatures.Type;

export const SenseVoiceSecondOpinion = Schema.Struct({
  status: Schema.Literals(["unconfigured", "unavailable", "available", "error"]),
  emotion: Schema.NullOr(Schema.String),
  events: Schema.Array(Schema.String),
  text: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
});
export type SenseVoiceSecondOpinion = typeof SenseVoiceSecondOpinion.Type;

export const VoiceAffectResult = Schema.Struct({
  features: VoiceAffectFeatures,
  tone: VoiceToneLabel,
  sarcasmCue: Schema.Literals(["low", "possible", "elevated"]),
  arousal: Schema.Finite,
  confidence: Schema.Finite,
  cues: Schema.Array(Schema.String),
  emotionCue: Schema.String,
  senseVoice: Schema.optionalKey(SenseVoiceSecondOpinion),
});
export type VoiceAffectResult = typeof VoiceAffectResult.Type;

export const ExpressiveTone = Schema.Literals([
  "neutral",
  "warm",
  "dry_wit",
  "focused",
  "urgent",
  "calm",
]);
export type ExpressiveTone = typeof ExpressiveTone.Type;

export const SpeechSegmentPlan = Schema.Struct({
  text: Schema.String,
  tone: ExpressiveTone,
  speedMultiplier: Schema.Finite,
  pauseBeforeMs: Schema.Finite,
  emphasisWords: Schema.Array(Schema.String),
});
export type SpeechSegmentPlan = typeof SpeechSegmentPlan.Type;

export const ParseExpressiveSpeechRequest = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(32_000)),
});
export type ParseExpressiveSpeechRequest = typeof ParseExpressiveSpeechRequest.Type;

export const ParsedExpressiveSpeech = Schema.Struct({
  displayText: Schema.String,
  segments: Schema.Array(SpeechSegmentPlan),
  dominantTone: ExpressiveTone,
});
export type ParsedExpressiveSpeech = typeof ParsedExpressiveSpeech.Type;

export const SpeakerAudioSource = Schema.Literals(["host_mic", "remote_client", "unknown"]);
export type SpeakerAudioSource = typeof SpeakerAudioSource.Type;

export const SpeakerVerificationRequest = Schema.Struct({
  modelPath: TrimmedString,
  profilePath: TrimmedString,
  source: SpeakerAudioSource,
});
export type SpeakerVerificationRequest = typeof SpeakerVerificationRequest.Type;

export const SpeakerVerificationResult = Schema.Struct({
  isOwner: Schema.Boolean,
  score: Schema.Finite,
  threshold: Schema.Finite,
  source: SpeakerAudioSource,
  checkedAt: Schema.String,
});
export type SpeakerVerificationResult = typeof SpeakerVerificationResult.Type;

export const VoiceSpeakerMatch = Schema.Literals(["matched", "mismatched", "unavailable"]);
export type VoiceSpeakerMatch = typeof VoiceSpeakerMatch.Type;

/** Memory ownership for one spoken turn: owner facts and guest facts must never share a subject. */
export const VoiceMemorySubject = Schema.String.check(
  Schema.isPattern(/^(owner|unknown|guest:[A-Za-z0-9_-]+)$/),
);
export type VoiceMemorySubject = typeof VoiceMemorySubject.Type;

export const voiceMemorySubjectFor = (input: {
  readonly speakerMatch: VoiceSpeakerMatch;
  readonly profileId?: string | null;
}): VoiceMemorySubject => {
  if (input.speakerMatch === "matched") return "owner";
  if (input.profileId) return `guest:${input.profileId}`;
  return "unknown";
};

export const TessVoiceProfileSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Local WeSpeaker/ECAPA-class ONNX embedding model. Blank means voice profiles are unavailable. */
  modelPath: TrimmedString,
  matchThreshold: Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 0.95 })),
  minSamplesForProfile: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 8 })),
  clipRetentionDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
  maxClips: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_000 })),
  clipMaxMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 20_000 })),
});
export type TessVoiceProfileSettings = typeof TessVoiceProfileSettings.Type;

export const DEFAULT_TESS_VOICE_PROFILE_SETTINGS: TessVoiceProfileSettings = {
  enabled: true,
  modelPath: "",
  matchThreshold: 0.75,
  minSamplesForProfile: 3,
  clipRetentionDays: 7,
  maxClips: 100,
  clipMaxMs: 5_000,
};

export const TessVoiceProfileSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  modelPath: Schema.optionalKey(TrimmedString),
  matchThreshold: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 0.95 })),
  ),
  minSamplesForProfile: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 8 })),
  ),
  clipRetentionDays: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
  ),
  maxClips: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_000 }))),
  clipMaxMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 20_000 })),
  ),
});
export type TessVoiceProfileSettingsPatch = typeof TessVoiceProfileSettingsPatch.Type;

export const VoiceProfileModelState = Schema.Literals([
  "disabled",
  "unconfigured",
  "missing",
  "ready",
  "dependency_missing",
  "error",
]);
export type VoiceProfileModelState = typeof VoiceProfileModelState.Type;

export const VoiceProfileSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  isOwner: Schema.Boolean,
  sampleCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  clipCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  lastHeardAt: Schema.String,
});
export type VoiceProfileSummary = typeof VoiceProfileSummary.Type;

export const VoiceProfileCandidateSummary = Schema.Struct({
  id: Schema.String,
  sampleCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  clipCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  firstHeardAt: Schema.String,
  lastHeardAt: Schema.String,
});
export type VoiceProfileCandidateSummary = typeof VoiceProfileCandidateSummary.Type;

export const VoiceProfileLibraryState = Schema.Struct({
  settings: TessVoiceProfileSettings,
  modelState: VoiceProfileModelState,
  ownerProfileId: Schema.NullOr(Schema.String),
  profiles: Schema.Array(VoiceProfileSummary),
  candidates: Schema.Array(VoiceProfileCandidateSummary),
  totalClipCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastError: Schema.NullOr(Schema.String),
});
export type VoiceProfileLibraryState = typeof VoiceProfileLibraryState.Type;

export const VoiceProfileClipSummary = Schema.Struct({
  id: Schema.String,
  profileId: Schema.NullOr(Schema.String),
  candidateId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  durationMs: Schema.Finite,
});
export type VoiceProfileClipSummary = typeof VoiceProfileClipSummary.Type;

export const VoiceProfileClipList = Schema.Struct({
  clips: Schema.Array(VoiceProfileClipSummary),
});
export type VoiceProfileClipList = typeof VoiceProfileClipList.Type;

export const VoiceProfileClipListQuery = Schema.Struct({
  profileId: Schema.optionalKey(Schema.String),
  candidateId: Schema.optionalKey(Schema.String),
});
export type VoiceProfileClipListQuery = typeof VoiceProfileClipListQuery.Type;

export const VoiceProfileObservation = Schema.Struct({
  status: Schema.Literals(["recorded", "disabled", "unavailable"]),
  reason: Schema.NullOr(Schema.String),
  speakerMatch: VoiceSpeakerMatch,
  speakerProfileId: Schema.NullOr(Schema.String),
  memorySubject: VoiceMemorySubject,
  profileId: Schema.NullOr(Schema.String),
  candidateId: Schema.NullOr(Schema.String),
  clipId: Schema.NullOr(Schema.String),
  score: Schema.NullOr(Schema.Finite),
  createdProfile: Schema.Boolean,
  observedAt: Schema.String,
});
export type VoiceProfileObservation = typeof VoiceProfileObservation.Type;

export const VoiceSpeakerMatchResult = Schema.Struct({
  speakerMatch: VoiceSpeakerMatch,
  speakerProfileId: Schema.NullOr(Schema.String),
  memorySubject: VoiceMemorySubject,
  score: Schema.NullOr(Schema.Finite),
  observedAt: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
});
export type VoiceSpeakerMatchResult = typeof VoiceSpeakerMatchResult.Type;

export const VoiceProfileObserveQuery = Schema.Struct({
  source: Schema.optionalKey(SpeakerAudioSource),
});
export type VoiceProfileObserveQuery = typeof VoiceProfileObserveQuery.Type;

export const VoiceProfileRenameRequest = Schema.Struct({
  name: TrimmedString.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
});
export type VoiceProfileRenameRequest = typeof VoiceProfileRenameRequest.Type;

export const VoiceProfileMergeRequest = Schema.Struct({
  sourceProfileId: TrimmedString.check(Schema.isMinLength(1)),
  targetProfileId: TrimmedString.check(Schema.isMinLength(1)),
});
export type VoiceProfileMergeRequest = typeof VoiceProfileMergeRequest.Type;

export const VoiceProfileSplitRequest = Schema.Struct({
  clipIds: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  name: Schema.optionalKey(TrimmedString.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
});
export type VoiceProfileSplitRequest = typeof VoiceProfileSplitRequest.Type;

export const VoiceProfileEvent = Schema.Struct({
  type: Schema.Literal("state"),
  reason: Schema.Literals([
    "snapshot",
    "observation",
    "settings_updated",
    "profile_renamed",
    "owner_changed",
    "profiles_merged",
    "profile_split",
    "profile_deleted",
    "clips_pruned",
    "cleared",
  ]),
  profileId: Schema.optionalKey(Schema.String),
  clipId: Schema.optionalKey(Schema.String),
  state: VoiceProfileLibraryState,
});
export type VoiceProfileEvent = typeof VoiceProfileEvent.Type;

export const FailoverHostRole = Schema.Literals(["imac_home", "vps_standby"]);
export type FailoverHostRole = typeof FailoverHostRole.Type;

export const FailoverComputerUseStatus = Schema.Literals(["available", "mac_away"]);
export type FailoverComputerUseStatus = typeof FailoverComputerUseStatus.Type;

export const FailoverHostHeartbeat = Schema.Struct({
  hostId: Schema.String,
  role: FailoverHostRole,
  timestampMs: Schema.Finite,
  stateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  capabilities: Schema.Struct({
    foregroundComputerControl: Schema.Boolean,
    backgroundWorkspace: Schema.Boolean,
    visibleBrowser: Schema.Boolean,
    headlessBrowser: Schema.Boolean,
    workers: Schema.Boolean,
  }),
});
export type FailoverHostHeartbeat = typeof FailoverHostHeartbeat.Type;

export const FailoverLeaseState = Schema.Struct({
  activeHostId: Schema.String,
  activeRole: FailoverHostRole,
  leaseAcquiredAtMs: Schema.Finite,
  leaseExpiresAtMs: Schema.Finite,
  generation: Schema.Int,
  replicatedStateVersion: Schema.Int,
});
export type FailoverLeaseState = typeof FailoverLeaseState.Type;

export const FailoverStatus = Schema.Struct({
  lease: Schema.NullOr(FailoverLeaseState),
  activeHostId: Schema.NullOr(Schema.String),
  activeRole: Schema.NullOr(FailoverHostRole),
  computerUseStatus: FailoverComputerUseStatus,
  headlessAvailable: Schema.Boolean,
  transition: Schema.Literals(["stable", "vps_takeover", "awaiting_home_return", "uninitialized"]),
  lastError: Schema.NullOr(Schema.String),
});
export type FailoverStatus = typeof FailoverStatus.Type;
