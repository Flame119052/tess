import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  IdentityDeviceKeyStorage,
  IdentityVerificationAttestation,
  IdentityVerificationChallenge,
  IdentityVerificationFailureReason,
  IdentityVerificationMethod,
} from "./identity.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  TESS_MIND_SWE_MODEL,
  TESS_MIND_SWE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
} from "./tessMind.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";
import {
  DEFAULT_TESS_VOICE_ENGINE_ENABLED,
  DEFAULT_TESS_VOICE_ENGINE_ENTRYPOINT_FIELD,
} from "./tessVoiceEngine.ts";

export const TESS_RUNTIME_STATUS_PATH = "/api/tess/runtime/status";
export const TESS_RUNTIME_TURN_PATH = "/api/tess/runtime/turn";
export const TESS_RUNTIME_CONFIRM_PATH = "/api/tess/runtime/confirm";
export const TESS_RUNTIME_CALLING_DEVICE_PATH = "/api/tess/runtime/calling-device";
export const TESS_RUNTIME_ABORT_PATH = "/api/tess/runtime/abort";
export const TESS_RUNTIME_RESET_PATH = "/api/tess/runtime/reset";
export const TESS_RUNTIME_TRACES_PATH = "/api/tess/runtime/traces";
export const TESS_RUNTIME_POLICY_PATH = "/api/tess/runtime/policy";
export const TESS_RUNTIME_SESSION_MAINTAIN_PATH = "/api/tess/runtime/session/maintain";
export const TESS_RUNTIME_SESSION_RESPOND_PATH = "/api/tess/runtime/session/respond";
export const TESS_RUNTIME_SESSION_EVENTS_PATH = "/api/tess/runtime/session/events";
export const TESS_RUNTIME_MEMORY_PATH = "/api/tess/runtime/memory";
export const TESS_RUNTIME_MEMORY_EVENTS_PATH = "/api/tess/runtime/memory/events";
export const TESS_RUNTIME_MEMORY_EXPORT_PATH = "/api/tess/runtime/memory/export";
export const TESS_RUNTIME_CAPABILITIES_PATH = "/api/tess/runtime/capabilities";
export const TESS_RUNTIME_MEMORY_EDIT_PATH = "/api/tess/runtime/memory/edit";
export const TESS_RUNTIME_MEMORY_CORRECT_PATH = "/api/tess/runtime/memory/correct";
export const TESS_RUNTIME_MEMORY_PIN_PATH = "/api/tess/runtime/memory/pin";
export const TESS_RUNTIME_PERSONAL_MEMORY_PATH = "/api/tess/runtime/personal-memory";
export const TESS_RUNTIME_PERSONAL_MEMORY_EVENTS_PATH = "/api/tess/runtime/personal-memory/events";
export const TESS_RUNTIME_DREAMS_PATH = "/api/tess/runtime/dreams";
export const TESS_RUNTIME_DREAMS_EVENTS_PATH = "/api/tess/runtime/dreams/events";
export const TESS_RUNTIME_DREAM_SETTINGS_PATH = "/api/tess/runtime/dreams/settings";
export const TESS_RUNTIME_MEMORY_FORGET_PATH = "/api/tess/runtime/memory/forget";
export const TESS_RUNTIME_INTENT_PATH = "/api/tess/runtime/intent";
export const TESS_RUNTIME_PROACTIVE_EVALUATE_PATH = "/api/tess/runtime/proactive/evaluate";
export const TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH = "/api/tess/runtime/proactive/suggestions";
export const TESS_RUNTIME_PROACTIVE_DISMISS_PATH = "/api/tess/runtime/proactive/dismiss";
export const TESS_RUNTIME_PROACTIVE_RESTORE_PATH = "/api/tess/runtime/proactive/restore";
export const TESS_RUNTIME_PROACTIVE_EVENTS_PATH = "/api/tess/runtime/proactive/events";
export const TESS_RUNTIME_PROFILE_PATH = "/api/tess/runtime/profile";
export const TESS_RUNTIME_PROFILE_RESET_PATH = "/api/tess/runtime/profile/reset";
export const TESS_RUNTIME_PROFILE_EVENTS_PATH = "/api/tess/runtime/profile/events";
export const TESS_RUNTIME_LIVE_PATH = "/api/tess/runtime/live";
export const TESS_RUNTIME_LIVE_ENABLED_PATH = "/api/tess/runtime/live/enabled";
export const TESS_RUNTIME_LIVE_DISMISS_PATH = "/api/tess/runtime/live/dismiss";
export const TESS_RUNTIME_LIVE_RESTORE_PATH = "/api/tess/runtime/live/restore";
export const TESS_RUNTIME_LIVE_EVENTS_PATH = "/api/tess/runtime/live/events";
export const TESS_RUNTIME_CONTEXT_PREVIEW_PATH = "/api/tess/runtime/context/preview";
export const TESS_RUNTIME_SESSIONS_PATH = "/api/tess/runtime/sessions";
export const TESS_RUNTIME_SESSION_READ_PATH = "/api/tess/runtime/sessions/read";
export const TESS_RUNTIME_SESSION_DELETE_PATH = "/api/tess/runtime/sessions/delete";
export const TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH = "/api/tess/runtime/sessions/events";
export const TESS_RUNTIME_ACTIVITY_PATH = "/api/tess/runtime/activity";
export const TESS_RUNTIME_ACTIVITY_LIST_PATH = "/api/tess/runtime/activity/list";
export const TESS_RUNTIME_ACTIVITY_PAUSE_PATH = "/api/tess/runtime/activity/pause";
export const TESS_RUNTIME_ACTIVITY_ENABLED_PATH = "/api/tess/runtime/activity/enabled";
export const TESS_RUNTIME_ACTIVITY_RESUME_PATH = "/api/tess/runtime/activity/resume";
export const TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH = "/api/tess/runtime/activity/exclude";
export const TESS_RUNTIME_ACTIVITY_INCLUDE_PATH = "/api/tess/runtime/activity/include";
export const TESS_RUNTIME_ACTIVITY_RETENTION_PATH = "/api/tess/runtime/activity/retention";
export const TESS_RUNTIME_ACTIVITY_DELETE_PATH = "/api/tess/runtime/activity/delete";
export const TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH = "/api/tess/runtime/activity/deep-look";
export const TESS_RUNTIME_ACTIVITY_ROLLUP_PATH = "/api/tess/runtime/activity/rollup";
export const TESS_RUNTIME_ACTIVITY_EVENTS_PATH = "/api/tess/runtime/activity/events";
export const TESS_RUNTIME_SESSION_PIN_PATH = "/api/tess/runtime/sessions/pin";
export const TESS_RUNTIME_SESSION_COMPACT_PATH = "/api/tess/runtime/sessions/compact";
export const TESS_RUNTIME_NOTIFICATIONS_PATH = "/api/tess/runtime/notifications";
export const TESS_RUNTIME_NOTIFICATIONS_CLEAR_PATH = "/api/tess/runtime/notifications/clear";
export const TESS_RUNTIME_NOTIFICATIONS_MUTE_PATH = "/api/tess/runtime/notifications/mute";
export const TESS_RUNTIME_NOTIFICATIONS_PARK_PATH = "/api/tess/runtime/notifications/park";
export const TESS_RUNTIME_NOTIFICATIONS_EVENTS_PATH = "/api/tess/runtime/notifications/events";
export const TESS_RUNTIME_TURN_QUEUE_PATH = "/api/tess/runtime/turn-queue";
export const TESS_RUNTIME_TURN_QUEUE_ACTION_PATH = "/api/tess/runtime/turn-queue/action";
export const TESS_RUNTIME_TURN_QUEUE_EVENTS_PATH = "/api/tess/runtime/turn-queue/events";
export const TESS_RUNTIME_QUARANTINE_PATH = "/api/tess/runtime/quarantine";
export const TESS_RUNTIME_QUARANTINE_ACTION_PATH = "/api/tess/runtime/quarantine/action";
export const TESS_RUNTIME_QUARANTINE_EVENTS_PATH = "/api/tess/runtime/quarantine/events";
export const TESS_RUNTIME_ERASE_PATH = "/api/tess/runtime/erase";
export const TESS_RUNTIME_ERASE_TOMBSTONES_PATH = "/api/tess/runtime/erase/tombstones";
export const TESS_RUNTIME_ERASE_EVENTS_PATH = "/api/tess/runtime/erase/events";
export const TESS_RUNTIME_BRAIN_PATH = "/api/tess/runtime/brain";
export const TESS_RUNTIME_ROLE_MODELS_PATH = "/api/tess/runtime/role-models";
export const TESS_RUNTIME_CONNECTORS_PATH = "/api/tess/runtime/connectors";
export const TESS_RUNTIME_CONNECTORS_EVENTS_PATH = "/api/tess/runtime/connectors/events";
export const TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH = "/api/tess/runtime/connectors/authorize";
export const TESS_RUNTIME_CONNECTOR_SCOPE_PATH = "/api/tess/runtime/connectors/scope";
export const TESS_RUNTIME_CONNECTOR_ENABLED_PATH = "/api/tess/runtime/connectors/enabled";
export const TESS_RUNTIME_CONNECTOR_REMOVE_PATH = "/api/tess/runtime/connectors/remove";

export const DEFAULT_TESS_SESSION_ID = "default";
const DEFAULT_TESS_MAX_TOOL_STEPS = 8;

/** Fifteen quiet minutes end a Tess session unless its owner pinned it open. */
export const DEFAULT_TESS_INACTIVITY_TIMEOUT_MS = 900_000;
/** How long the end-of-session prompt waits for an answer before ending on its own. */
export const DEFAULT_TESS_END_PROMPT_GRACE_MS = 25_000;
const DEFAULT_TESS_PROACTIVE_RATE_LIMIT_MS = 300_000;
/** Raw voice/session archives are exact for one day, then only their written summary remains. */
const DEFAULT_TESS_SESSION_ARCHIVE_RETENTION_MS = 86_400_000;
const DEFAULT_TESS_TURN_QUEUE_PRIORITY = "typed_first" as const;
/** §3's whole local voice stack; VoiceMemoryCoordinator unloads idle peers past it. */
export const DEFAULT_TESS_VOICE_RAM_CAP_MB = 1_024;
/** §4's steady state on disk: ~0.6 GB of data plus two model versions. */
export const DEFAULT_TESS_VOICE_STORAGE_CAP_MB = 1_536;

/**
 * `subscription-cli` runs turns through T3's own connected provider CLIs, so a plan subscription
 * serves Tess without an API key. The value is part of the wire contract; the CLI-only path is
 * enforced server-side, where only the provider driver layer is reachable from that mode.
 */
export const TessRuntimeProviderMode = Schema.Literals([
  "openai-compatible",
  "anthropic",
  "subscription-cli",
]);
export type TessRuntimeProviderMode = typeof TessRuntimeProviderMode.Type;

export const TessToolRiskLevel = Schema.Literals([
  "read",
  "reversible",
  "sensitive",
  "destructive",
]);
export type TessToolRiskLevel = typeof TessToolRiskLevel.Type;

/** Whether a risk class may run directly or must be attested by the device owner first. */
export const TessRiskConfirmation = Schema.Literals(["none", "owner_presence"]);
export type TessRiskConfirmation = typeof TessRiskConfirmation.Type;

export const TessConfirmationLayer = Schema.Literals(["voice", "face", "touchid"]);
export type TessConfirmationLayer = typeof TessConfirmationLayer.Type;

export const TessConfirmationLayerRequirement = Schema.Literals(["always", "when_face_absent"]);
export type TessConfirmationLayerRequirement = typeof TessConfirmationLayerRequirement.Type;

export const TessConfirmationLayerPolicy = Schema.Struct({
  layer: TessConfirmationLayer,
  requirement: TessConfirmationLayerRequirement,
  summary: Schema.String,
});
export type TessConfirmationLayerPolicy = typeof TessConfirmationLayerPolicy.Type;

/**
 * Owner presence is a layered decision, not a fallback chain the server can silently skip.
 * Voice always comes first; Touch ID is only a substitute for a face that could not be present
 * at all, never for a face that was present and failed verification.
 */
export const TESS_CONFIRMATION_LAYER_POLICY = [
  {
    layer: "voice",
    requirement: "always",
    summary: "The owner answers yes out loud; speaker matching is enforced when available.",
  },
  {
    layer: "face",
    requirement: "always",
    summary: "Beyond-Glance proves the owner is present for the exact action.",
  },
  {
    layer: "touchid",
    requirement: "when_face_absent",
    summary: "Touch ID is used only when there is no camera, no face in frame, or no enrollment.",
  },
] as const satisfies ReadonlyArray<{
  readonly layer: TessConfirmationLayer;
  readonly requirement: TessConfirmationLayerRequirement;
  readonly summary: string;
}>;

export const TessRiskPolicyEntry = Schema.Struct({
  riskLevel: TessToolRiskLevel,
  confirmation: TessRiskConfirmation,
  confirmationLayers: Schema.Array(TessConfirmationLayerPolicy),
  challenge: IdentityVerificationChallenge,
  summary: Schema.String,
  examples: Schema.Array(Schema.String),
});
export type TessRiskPolicyEntry = typeof TessRiskPolicyEntry.Type;

/**
 * The risky-action policy is data so server, MCP, and UI render the same boundary. `sensitive`
 * actions act for the owner outside the local workspace; `destructive` actions destroy or overwrite.
 */
export const TESS_TOOL_RISK_POLICY = [
  {
    riskLevel: "read",
    confirmation: "none",
    confirmationLayers: [],
    challenge: "none",
    summary: "Reads state or returns information without changing anything.",
    examples: ["read a file", "inspect status", "search the workspace"],
  },
  {
    riskLevel: "reversible",
    confirmation: "none",
    confirmationLayers: [],
    challenge: "none",
    summary: "Changes local state in a way Tess can undo or the owner can easily reverse.",
    examples: ["edit a draft", "rename a local artifact"],
  },
  {
    riskLevel: "sensitive",
    confirmation: "owner_presence",
    confirmationLayers: TESS_CONFIRMATION_LAYER_POLICY,
    challenge: "none",
    summary:
      "Acts externally or submits something for the owner, so presence must be proven first.",
    examples: [
      "send a message",
      "push commits",
      "run a shell command",
      "make a purchase",
      "submit a form on screen",
    ],
  },
  {
    riskLevel: "destructive",
    confirmation: "owner_presence",
    confirmationLayers: TESS_CONFIRMATION_LAYER_POLICY,
    challenge: "blink",
    summary: "Deletes, overwrites, revokes, or otherwise destroys data.",
    examples: ["delete files", "drop data", "revoke access"],
  },
] as const satisfies ReadonlyArray<{
  readonly riskLevel: TessToolRiskLevel;
  readonly confirmation: TessRiskConfirmation;
  readonly confirmationLayers: ReadonlyArray<TessConfirmationLayerPolicy>;
  readonly challenge: IdentityVerificationChallenge;
  readonly summary: string;
  readonly examples: ReadonlyArray<string>;
}>;

/** The answer Tess heard out loud. The server never treats this alone as owner presence. */
export const TessVoiceHeard = Schema.Literals(["yes", "no"]);
export type TessVoiceHeard = typeof TessVoiceHeard.Type;

/** Speaker verification state; unavailable means the local voice-profile module cannot prove either way. */
export const TessSpeakerMatch = Schema.Literals(["matched", "mismatched", "unavailable"]);
export type TessSpeakerMatch = typeof TessSpeakerMatch.Type;

/** Small plug-in boundary for the SpeakerIdentityPolicy module. */
export const TessVoiceConfirmationResult = Schema.Struct({
  heard: TessVoiceHeard,
  speakerMatch: TessSpeakerMatch,
  speakerProfileId: Schema.optionalKey(Schema.String),
  fallbackMethod: Schema.optionalKey(Schema.Literals(["passkey", "password", "password_totp"])),
});
export type TessVoiceConfirmationResult = typeof TessVoiceConfirmationResult.Type;

export const TessConfirmationMethod = Schema.Literals([
  "face",
  "touchid",
  "spoken",
  "passkey",
  "password",
  "password_totp",
]);
export type TessConfirmationMethod = typeof TessConfirmationMethod.Type;

export const TessConfirmationOutcome = Schema.Literals([
  "approved",
  "denied",
  "cancelled",
  "failed",
]);
export type TessConfirmationOutcome = typeof TessConfirmationOutcome.Type;

export const TessConfirmationFailureReason = Schema.Union([
  IdentityVerificationFailureReason,
  Schema.Literals(["speaker_mismatched", "touchid_unavailable"]),
]);
export type TessConfirmationFailureReason = typeof TessConfirmationFailureReason.Type;

export const TessConfirmationLayerTrace = Schema.Struct({
  layer: TessConfirmationLayer,
  outcome: Schema.Literals(["passed", "failed", "unavailable"]),
  speakerMatch: Schema.optionalKey(TessSpeakerMatch),
  failureReason: Schema.optionalKey(TessConfirmationFailureReason),
  detail: Schema.optionalKey(Schema.String),
  finishedAt: Schema.String,
});
export type TessConfirmationLayerTrace = typeof TessConfirmationLayerTrace.Type;

export const TessConfirmationRefusal = Schema.Literals([
  "not_found",
  "verification_in_progress",
  "fallback_rejected",
  "verification_locked",
]);
export type TessConfirmationRefusal = typeof TessConfirmationRefusal.Type;
export const TessConfirmationAssurance = Schema.Literals(["voiceFaceTouchId"]);
export type TessConfirmationAssurance = typeof TessConfirmationAssurance.Type;

export const TessTurnOutcome = Schema.Literals(["completed", "aborted", "denied", "error"]);
export type TessTurnOutcome = typeof TessTurnOutcome.Type;

export const TessRuntimeMaxToolSteps = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 20 }),
);
export type TessRuntimeMaxToolSteps = typeof TessRuntimeMaxToolSteps.Type;

export const TessSessionInactivityTimeoutMs = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }),
);
export type TessSessionInactivityTimeoutMs = typeof TessSessionInactivityTimeoutMs.Type;

export const TessSessionEndPromptGraceMs = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000, maximum: 600_000 }),
);
export type TessSessionEndPromptGraceMs = typeof TessSessionEndPromptGraceMs.Type;

/** `active` counts down, `awaiting_end_decision` holds the spoken prompt open, `ended` is closed. */
export const TessSessionState = Schema.Literals(["active", "awaiting_end_decision", "ended"]);
export type TessSessionState = typeof TessSessionState.Type;

export const TessSessionEndAction = Schema.Literals(["keep", "end"]);
export type TessSessionEndAction = typeof TessSessionEndAction.Type;

export const TessSessionEndReason = Schema.Literals(["user", "grace_expired", "manual"]);
export type TessSessionEndReason = typeof TessSessionEndReason.Type;

export const TessSessionStatus = Schema.Struct({
  sessionId: Schema.String,
  state: TessSessionState,
  /** An owner pin: a maintained session never prompts and never ends on inactivity. */
  maintainSession: Schema.Boolean,
  idleMs: Schema.Finite,
  inactivityTimeoutMs: Schema.Finite,
  endPromptGraceMs: Schema.Finite,
  /** When the open `session_end_prompt` closes itself; null unless one is open. */
  promptExpiresAt: Schema.NullOr(Schema.String),
});
export type TessSessionStatus = typeof TessSessionStatus.Type;

/** Session lifecycle events, for a voice client that stays connected between turns. */
export const TessRuntimeSessionEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session_end_prompt"),
    sessionId: Schema.String,
    /** The line Tess speaks; the client reads it aloud and waits for the reply. */
    prompt: Schema.String,
    inactivityTimeoutMs: Schema.Finite,
    endPromptGraceMs: Schema.Finite,
    expiresAt: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("session_ended"),
    sessionId: Schema.String,
    reason: TessSessionEndReason,
  }),
]);
export type TessRuntimeSessionEvent = typeof TessRuntimeSessionEvent.Type;

export const TessRuntimeSessionMaintainRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  maintainSession: Schema.Boolean,
});
export type TessRuntimeSessionMaintainRequest = typeof TessRuntimeSessionMaintainRequest.Type;

export const TessRuntimeSessionMaintainResponse = Schema.Struct({
  sessionId: Schema.String,
  maintainSession: Schema.Boolean,
  session: TessSessionStatus,
});
export type TessRuntimeSessionMaintainResponse = typeof TessRuntimeSessionMaintainResponse.Type;

/**
 * Answers an open end prompt. Either names the decision outright (`action`) or carries what the
 * owner said, which the server reads with the same interpreter the voice client uses.
 */
export const TessRuntimeSessionRespondRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  action: Schema.optionalKey(TessSessionEndAction),
  utterance: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
});
export type TessRuntimeSessionRespondRequest = typeof TessRuntimeSessionRespondRequest.Type;

export const TessRuntimeSessionRespondResponse = Schema.Struct({
  sessionId: Schema.String,
  /** Null when the request carried neither an action nor a reply Tess understood. */
  action: Schema.NullOr(TessSessionEndAction),
  state: TessSessionState,
  /** True when this answer closed the session, so the client starts fresh next time. */
  ended: Schema.Boolean,
  maintainSession: Schema.Boolean,
});
export type TessRuntimeSessionRespondResponse = typeof TessRuntimeSessionRespondResponse.Type;

/** Capabilities a connector declares. `write` is reversible owner data; `destructive` is not. */
export const TessConnectorCapability = Schema.Literals([
  "read",
  "write",
  "search",
  "execute",
  "destructive",
]);
export type TessConnectorCapability = typeof TessConnectorCapability.Type;

export const TessConnectorTransportKind = Schema.Literals(["stdio", "http"]);
export type TessConnectorTransportKind = typeof TessConnectorTransportKind.Type;

export const TessConnectorAuthorizationState = Schema.Literals([
  "not_required",
  "required",
  "authorized",
]);
export type TessConnectorAuthorizationState = typeof TessConnectorAuthorizationState.Type;

export const TessConnectorId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(120),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/i),
);
export type TessConnectorId = typeof TessConnectorId.Type;

const TessConnectorSecretMap = Schema.Record(TrimmedNonEmptyString, SettingsSecretValue);
const TessConnectorSecretStatusMap = Schema.Record(TrimmedNonEmptyString, Schema.Boolean);

/** A bearer token kept as a credential setting; only the resolved header reaches the CLI. */
export const TessConnectorAuth = Schema.NullOr(
  Schema.Struct({
    type: Schema.Literal("bearer"),
    token: SettingsSecretValue,
  }),
);
export type TessConnectorAuth = typeof TessConnectorAuth.Type;

/**
 * Tess's provider-independent MCP connector record. Secret values never belong in prompts; the
 * settings secret machinery stores literals outside settings and the runtime resolves them only
 * into the official MCP transport configuration.
 */
export const TessConnectorConfig = Schema.Struct({
  id: TessConnectorId,
  presetId: Schema.optionalKey(TessConnectorId),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  transport: TessConnectorTransportKind,
  enabled: Schema.Boolean,
  capabilities: Schema.Array(TessConnectorCapability),
  /** Empty means every tool the server exposes. Names are MCP tool names, not connector ids. */
  toolAllowlist: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  requiredSecrets: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  command: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(2048))),
  env: TessConnectorSecretMap,
  url: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  headers: TessConnectorSecretMap,
  auth: TessConnectorAuth,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type TessConnectorConfig = typeof TessConnectorConfig.Type;

/** Client-safe connector state: credential presence only, never credential material. */
export const TessConnectorSummary = Schema.Struct({
  id: TessConnectorId,
  presetId: Schema.optionalKey(TessConnectorId),
  label: Schema.String,
  transport: TessConnectorTransportKind,
  enabled: Schema.Boolean,
  authorization: TessConnectorAuthorizationState,
  capabilities: Schema.Array(TessConnectorCapability),
  toolAllowlist: Schema.Array(Schema.String),
  requiredSecrets: Schema.Array(Schema.String),
  command: Schema.optionalKey(Schema.String),
  args: Schema.Array(Schema.String),
  env: TessConnectorSecretStatusMap,
  url: Schema.optionalKey(Schema.String),
  headers: TessConnectorSecretStatusMap,
  authConfigured: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type TessConnectorSummary = typeof TessConnectorSummary.Type;

/** A supported first-party connector recipe. Recipes are templates; adding one creates a stored connector. */
export const TessConnectorCatalogEntry = Schema.Struct({
  presetId: TessConnectorId,
  label: Schema.String,
  description: Schema.String,
  transport: TessConnectorTransportKind,
  capabilities: Schema.Array(TessConnectorCapability),
  requiredSecrets: Schema.Array(Schema.String),
  configurableRoots: Schema.Boolean,
});
export type TessConnectorCatalogEntry = typeof TessConnectorCatalogEntry.Type;

export const TESS_CONNECTOR_CATALOG: ReadonlyArray<TessConnectorCatalogEntry> = [
  {
    presetId: "filesystem",
    label: "Files",
    description:
      "Reads and writes only the filesystem roots the owner adds, through the reference filesystem MCP server.",
    transport: "stdio",
    capabilities: ["read", "write"],
    requiredSecrets: [],
    configurableRoots: true,
  },
  {
    presetId: "github",
    label: "GitHub",
    description:
      "Reads GitHub repositories, issues, and pull requests through GitHub's MCP server.",
    transport: "http",
    capabilities: ["read", "search"],
    requiredSecrets: ["token"],
    configurableRoots: false,
  },
  {
    presetId: "brave-search",
    label: "Web search",
    description: "Searches the web through the reference Brave Search MCP server.",
    transport: "stdio",
    capabilities: ["read", "search"],
    requiredSecrets: ["BRAVE_API_KEY"],
    configurableRoots: false,
  },
];

export const TessConnectorListResponse = Schema.Struct({
  connectors: Schema.Array(TessConnectorSummary),
  catalog: Schema.Array(TessConnectorCatalogEntry),
});
export type TessConnectorListResponse = typeof TessConnectorListResponse.Type;

/** Adds either a catalog preset or a custom MCP server. Exactly one shape is accepted server-side. */
export const TessConnectorAddRequest = Schema.Struct({
  presetId: Schema.optionalKey(TessConnectorId),
  id: Schema.optionalKey(TessConnectorId),
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  enabled: Schema.optionalKey(Schema.Boolean),
  capabilities: Schema.optionalKey(Schema.Array(TessConnectorCapability)),
  toolAllowlist: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  ),
  requiredSecrets: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  ),
  filesystemRoots: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  ),
  secrets: Schema.optionalKey(TessConnectorSecretMap),
  transport: Schema.optionalKey(TessConnectorTransportKind),
  command: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  args: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(2048)))),
  env: Schema.optionalKey(TessConnectorSecretMap),
  url: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  headers: Schema.optionalKey(TessConnectorSecretMap),
  auth: Schema.optionalKey(TessConnectorAuth),
});
export type TessConnectorAddRequest = typeof TessConnectorAddRequest.Type;

export const TessConnectorAuthorizeRequest = Schema.Struct({
  id: TessConnectorId,
  secrets: TessConnectorSecretMap,
});
export type TessConnectorAuthorizeRequest = typeof TessConnectorAuthorizeRequest.Type;

export const TessConnectorScopeRequest = Schema.Struct({
  id: TessConnectorId,
  capabilities: Schema.Array(TessConnectorCapability),
  toolAllowlist: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** Filesystem presets rebuild their official server arguments from these roots. */
  filesystemRoots: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  ),
});
export type TessConnectorScopeRequest = typeof TessConnectorScopeRequest.Type;

export const TessConnectorEnabledRequest = Schema.Struct({
  id: TessConnectorId,
  enabled: Schema.Boolean,
});
export type TessConnectorEnabledRequest = typeof TessConnectorEnabledRequest.Type;

export const TessConnectorRemoveRequest = Schema.Struct({ id: TessConnectorId });
export type TessConnectorRemoveRequest = typeof TessConnectorRemoveRequest.Type;

export const TessConnectorMutationResponse = Schema.Struct({
  connector: TessConnectorSummary,
  connectors: Schema.Array(TessConnectorSummary),
});
export type TessConnectorMutationResponse = typeof TessConnectorMutationResponse.Type;

export const TessConnectorEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("connector_added"), connector: TessConnectorSummary }),
  Schema.Struct({ type: Schema.Literal("connector_updated"), connector: TessConnectorSummary }),
  Schema.Struct({
    type: Schema.Literal("connector_removed"),
    id: TessConnectorId,
    label: Schema.String,
  }),
]);
export type TessConnectorEvent = typeof TessConnectorEvent.Type;

const TESS_RUNTIME_MODEL_ROLES = [
  "brain",
  "dreaming",
  "selfImprovementScout",
  "selfImprovementResearcher",
  "selfImprovementReviewer",
  "evalJudge",
] as const;
export const TessRuntimeModelRole = Schema.Literals(TESS_RUNTIME_MODEL_ROLES);
export type TessRuntimeModelRole = typeof TessRuntimeModelRole.Type;

export const TESS_RUNTIME_ROLE_MODEL_OVERRIDE_ROLES = [
  "dreaming",
  "selfImprovementScout",
  "selfImprovementResearcher",
  "selfImprovementReviewer",
  "evalJudge",
] as const;
export const TessRuntimeRoleModelOverrideRole = Schema.Literals(
  TESS_RUNTIME_ROLE_MODEL_OVERRIDE_ROLES,
);
export type TessRuntimeRoleModelOverrideRole = typeof TessRuntimeRoleModelOverrideRole.Type;

/** One connected provider/model pair a non-conversation Tess role may use instead of the brain. */
export const TessRuntimeRoleModelSelection = ModelSelection;
export type TessRuntimeRoleModelSelection = typeof TessRuntimeRoleModelSelection.Type;

const roleModelOverrideField = Schema.NullOr(TessRuntimeRoleModelSelection).pipe(
  Schema.withDecodingDefault(Effect.succeed(null)),
);

/** Sparse owner overrides. A null role follows the brain; it never blocks the brain from changing. */
export const TessRuntimeRoleModelOverrides = Schema.Struct({
  dreaming: roleModelOverrideField,
  selfImprovementScout: roleModelOverrideField,
  selfImprovementResearcher: roleModelOverrideField,
  selfImprovementReviewer: roleModelOverrideField,
  evalJudge: roleModelOverrideField,
});
export type TessRuntimeRoleModelOverrides = typeof TessRuntimeRoleModelOverrides.Type;

const terraSelection = (): TessRuntimeRoleModelSelection => ({
  instanceId: ProviderInstanceId.make(TESS_MIND_TERRA_PROVIDER_INSTANCE_ID),
  model: TESS_MIND_TERRA_MODEL,
});
const sweSelection = (): TessRuntimeRoleModelSelection => ({
  instanceId: ProviderInstanceId.make(TESS_MIND_SWE_PROVIDER_INSTANCE_ID),
  model: TESS_MIND_SWE_MODEL,
});

const DEFAULT_TESS_RUNTIME_ROLE_MODEL_OVERRIDES: TessRuntimeRoleModelOverrides = {
  dreaming: terraSelection(),
  selfImprovementScout: terraSelection(),
  selfImprovementResearcher: terraSelection(),
  selfImprovementReviewer: terraSelection(),
  evalJudge: sweSelection(),
};

/** A role-model patch. Null clears that role's override, so the role falls back to the brain. */
export const TessRuntimeRoleModelOverridesPatch = Schema.Struct({
  dreaming: Schema.optionalKey(Schema.NullOr(TessRuntimeRoleModelSelection)),
  selfImprovementScout: Schema.optionalKey(Schema.NullOr(TessRuntimeRoleModelSelection)),
  selfImprovementResearcher: Schema.optionalKey(Schema.NullOr(TessRuntimeRoleModelSelection)),
  selfImprovementReviewer: Schema.optionalKey(Schema.NullOr(TessRuntimeRoleModelSelection)),
  evalJudge: Schema.optionalKey(Schema.NullOr(TessRuntimeRoleModelSelection)),
});
export type TessRuntimeRoleModelOverridesPatch = typeof TessRuntimeRoleModelOverridesPatch.Type;

export const TessRuntimeConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  providerMode: TessRuntimeProviderMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("subscription-cli" as const)),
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
  /** A provider instance already connected in T3 Code; subscription mode runs turns through it. */
  subscriptionProviderInstanceId: Schema.String.check(Schema.isMaxLength(200)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  subscriptionModel: Schema.String.check(Schema.isMaxLength(200)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  roleModels: TessRuntimeRoleModelOverrides.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_RUNTIME_ROLE_MODEL_OVERRIDES)),
  ),
  inactivityTimeoutMs: TessSessionInactivityTimeoutMs.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_INACTIVITY_TIMEOUT_MS)),
  ),
  endPromptGraceMs: TessSessionEndPromptGraceMs.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_END_PROMPT_GRACE_MS)),
  ),
  sessionArchiveRetentionMs: Schema.Int.check(
    Schema.isBetween({ minimum: 60_000, maximum: 604_800_000 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_SESSION_ARCHIVE_RETENTION_MS))),
  turnQueuePriority: Schema.Literals(["typed_first", "voice_first"]).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_TURN_QUEUE_PRIORITY)),
  ),
  /** RAM the local voice models may hold at once, in MB. */
  voiceRamCapMb: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 8_192 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_VOICE_RAM_CAP_MB)),
  ),
  /** Everything the voice side keeps on disk, in MB: clips, scene rows, models and logs. */
  voiceStorageCapMb: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 65_536 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_VOICE_STORAGE_CAP_MB)),
  ),
  /** Off by default: the engine opens the microphone, so the owner turns it on. */
  voiceEngineEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_VOICE_ENGINE_ENABLED)),
  ),
  /** A dev override for the engine entrypoint; a packaged server always runs its bundle. */
  voiceEngineEntrypoint: DEFAULT_TESS_VOICE_ENGINE_ENTRYPOINT_FIELD,
  /** Off by default: proactive mode may suggest, but never act. */
  proactiveEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  proactiveRateLimitMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_PROACTIVE_RATE_LIMIT_MS))),
});
export type TessRuntimeConfig = typeof TessRuntimeConfig.Type;

export const DEFAULT_TESS_RUNTIME_CONFIG: TessRuntimeConfig = Schema.decodeSync(TessRuntimeConfig)(
  {},
);

/** Resolves every role from one config. Non-brain overrides are connected-provider selections. */
export function resolveTessRuntimeRoleModel(
  config: Pick<
    TessRuntimeConfig,
    "providerMode" | "model" | "subscriptionProviderInstanceId" | "subscriptionModel" | "roleModels"
  >,
  role: TessRuntimeModelRole,
): TessRuntimeEffectiveRoleModel {
  const brain = {
    providerMode: config.providerMode,
    providerInstanceId:
      config.providerMode === "subscription-cli"
        ? config.subscriptionProviderInstanceId.trim()
        : "",
    model:
      config.providerMode === "subscription-cli"
        ? config.subscriptionModel.trim()
        : config.model.trim(),
  };
  if (role === "brain") return { ...brain, inherited: false };
  const override = {
    dreaming: config.roleModels.dreaming,
    selfImprovementScout: config.roleModels.selfImprovementScout,
    selfImprovementResearcher: config.roleModels.selfImprovementResearcher,
    selfImprovementReviewer: config.roleModels.selfImprovementReviewer,
    evalJudge: config.roleModels.evalJudge,
  }[role];
  if (override === null) return { ...brain, inherited: true };
  return {
    providerMode: "subscription-cli",
    providerInstanceId: override.instanceId,
    model: override.model,
    inherited: false,
  };
}

export const TESS_DEFAULT_SUBSCRIPTION_MODEL = "claude-haiku-5-5";

/** One model a connected provider exposes for Tess's subscription brain. */
export const TessRuntimeBrainModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  isDefault: Schema.Boolean,
  isCustom: Schema.Boolean,
  isLegacy: Schema.Boolean,
});
export type TessRuntimeBrainModel = typeof TessRuntimeBrainModel.Type;

/** Whether one connected provider can run Tess, and the models it offers when it can. */
export const TessRuntimeBrainProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  driverKind: Schema.String,
  /** Plain-language label for `driverKind`; older servers omit it. */
  driverLabel: Schema.optional(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  supported: Schema.Boolean,
  /** Plain-language reason Tess cannot use this provider; null when it can. */
  detail: Schema.NullOr(Schema.String),
  models: Schema.Array(TessRuntimeBrainModel),
});
export type TessRuntimeBrainProvider = typeof TessRuntimeBrainProvider.Type;

/** The effective brain Tess will use. `automatic` means the server picked the subscription default. */
export const TessRuntimeBrain = Schema.Struct({
  providerMode: TessRuntimeProviderMode,
  providerInstanceId: Schema.String,
  model: Schema.String,
  automatic: Schema.Boolean,
});
export type TessRuntimeBrain = typeof TessRuntimeBrain.Type;

/** The effective provider and model one Tess role uses after applying the brain fallback. */
export const TessRuntimeEffectiveRoleModel = Schema.Struct({
  providerMode: TessRuntimeProviderMode,
  providerInstanceId: Schema.String,
  model: Schema.String,
  inherited: Schema.Boolean,
});
export type TessRuntimeEffectiveRoleModel = typeof TessRuntimeEffectiveRoleModel.Type;

/** Every Tess model role in one fixed shape, including the brain itself. */
export const TessRuntimeRoleModels = Schema.Struct({
  brain: TessRuntimeEffectiveRoleModel,
  dreaming: TessRuntimeEffectiveRoleModel,
  selfImprovementScout: TessRuntimeEffectiveRoleModel,
  selfImprovementResearcher: TessRuntimeEffectiveRoleModel,
  selfImprovementReviewer: TessRuntimeEffectiveRoleModel,
  evalJudge: TessRuntimeEffectiveRoleModel,
});
export type TessRuntimeRoleModels = typeof TessRuntimeRoleModels.Type;

export const TessRuntimeSetRoleModelRequest = Schema.Struct({
  role: TessRuntimeRoleModelOverrideRole,
  selection: Schema.NullOr(TessRuntimeRoleModelSelection),
});
export type TessRuntimeSetRoleModelRequest = typeof TessRuntimeSetRoleModelRequest.Type;

export const TessRuntimeBrainCatalog = Schema.Struct({
  brain: TessRuntimeBrain,
  roleModels: TessRuntimeRoleModels,
  providers: Schema.Array(TessRuntimeBrainProvider),
});
export type TessRuntimeBrainCatalog = typeof TessRuntimeBrainCatalog.Type;

export interface TessHarnessLeanProfile {
  readonly driverKind: string;
  readonly label: string;
  readonly status: "lean" | "partial";
  readonly detail: string;
}

/** Officially supported lean posture by harness; provider instances supply the live connection state. */
export const TESS_HARNESS_LEAN_PROFILES: ReadonlyArray<TessHarnessLeanProfile> = [
  {
    driverKind: "claudeAgent",
    label: "Claude Code",
    status: "lean",
    detail:
      "Official Agent SDK custom prompt, no built-in tools or skills, no project settings, and scoped MCP connectors. Endpoint-managed policy may still apply.",
  },
  {
    driverKind: "codex",
    label: "Codex",
    status: "lean",
    detail:
      "Official app-server ephemeral read-only thread with project documents, hosted search, coding features, hooks, and skills disabled.",
  },
  {
    driverKind: "acpRegistry",
    label: "ACP providers",
    status: "partial",
    detail:
      "Official ACP MCP negotiation and model selection are used. ACP has no standard tool stripping, replacement system prompt, or per-server tool allowlist.",
  },
];

/** API-key modes stay explicit options; subscription mode names an instance and may omit its model. */
export const TessRuntimeBrainSelection = Schema.Struct({
  providerMode: TessRuntimeProviderMode,
  providerInstanceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type TessRuntimeBrainSelection = typeof TessRuntimeBrainSelection.Type;

export const TessRuntimeConfigPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  providerMode: Schema.optionalKey(TessRuntimeProviderMode),
  baseUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  apiKey: Schema.optionalKey(SettingsSecretValue),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  fastModel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  systemPromptOverride: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  maxToolSteps: Schema.optionalKey(TessRuntimeMaxToolSteps),
  subscriptionProviderInstanceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  subscriptionModel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  roleModels: Schema.optionalKey(TessRuntimeRoleModelOverridesPatch),
  inactivityTimeoutMs: Schema.optionalKey(TessSessionInactivityTimeoutMs),
  endPromptGraceMs: Schema.optionalKey(TessSessionEndPromptGraceMs),
  sessionArchiveRetentionMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 604_800_000 })),
  ),
  turnQueuePriority: Schema.optionalKey(Schema.Literals(["typed_first", "voice_first"])),
  voiceRamCapMb: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 8_192 })),
  ),
  voiceStorageCapMb: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 65_536 })),
  ),
  voiceEngineEnabled: Schema.optionalKey(Schema.Boolean),
  voiceEngineEntrypoint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
  proactiveEnabled: Schema.optionalKey(Schema.Boolean),
  proactiveRateLimitMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 })),
  ),
});
export type TessRuntimeConfigPatch = typeof TessRuntimeConfigPatch.Type;

export const TessTurnTimingMetrics = Schema.Struct({
  startedAt: Schema.String,
  firstTokenMs: Schema.NullOr(Schema.Finite),
  firstSentenceMs: Schema.NullOr(Schema.Finite),
  totalMs: Schema.Finite,
});
export type TessTurnTimingMetrics = typeof TessTurnTimingMetrics.Type;

export const TessCallerOwnerAuthenticationMethod = Schema.Literals([
  "face",
  "touchid",
  "platform_biometric",
  "device_passcode",
]);
export type TessCallerOwnerAuthenticationMethod = typeof TessCallerOwnerAuthenticationMethod.Type;

export const TessCallingDeviceCapabilities = Schema.Struct({
  microphone: Schema.Boolean,
  camera: Schema.Boolean,
  touchId: Schema.Boolean,
  platformPasskey: Schema.Boolean,
  hardwarePasskey: Schema.Boolean,
  speakers: Schema.optionalKey(Schema.Boolean),
  face: Schema.optionalKey(Schema.Boolean),
  platformBiometric: Schema.optionalKey(Schema.Boolean),
  screen: Schema.optionalKey(Schema.Boolean),
  computerUse: Schema.optionalKey(Schema.Boolean),
  pairedBrowser: Schema.optionalKey(Schema.Boolean),
  ownerAuthenticationMethods: Schema.optionalKey(Schema.Array(TessCallerOwnerAuthenticationMethod)),
  platform: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  sessionId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  environmentId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  deviceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  devicePublicKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  deviceKeyStorage: Schema.optionalKey(IdentityDeviceKeyStorage),
  updatedAt: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});
export type TessCallingDeviceCapabilities = typeof TessCallingDeviceCapabilities.Type;

export const TessCallerDeviceOperation = Schema.Literals([
  "voice_input",
  "tts_output",
  "face_verify",
  "biometric_verify",
  "screen_observe",
  "computer_use",
  "browser_use",
]);
export type TessCallerDeviceOperation = typeof TessCallerDeviceOperation.Type;

export const TessCallerDeviceExecutionRequest = Schema.Struct({
  executionId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  operation: TessCallerDeviceOperation,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  inputJson: Schema.String.check(Schema.isMaxLength(64_000)),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 120_000 })),
  createdAt: Schema.String,
});
export type TessCallerDeviceExecutionRequest = typeof TessCallerDeviceExecutionRequest.Type;

export const TessCallerDeviceExecutionResult = Schema.Struct({
  executionId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  ok: Schema.Boolean,
  outputJson: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64_000))),
  attestation: Schema.optionalKey(IdentityVerificationAttestation),
  failure: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessCallerDeviceExecutionResult = typeof TessCallerDeviceExecutionResult.Type;

export const TessCallerDeviceRoute = Schema.Literals([
  "caller",
  "other_enrolled_device",
  "fallback_auth",
  "unavailable",
]);
export type TessCallerDeviceRoute = typeof TessCallerDeviceRoute.Type;

export const TessDeviceTarget = Schema.Literals(["host", "caller", "unavailable"]);
export type TessDeviceTarget = typeof TessDeviceTarget.Type;

/** Where the host ran a device-bound tool call, and why. Streamed on the turn as `device_route`. */
export const TessDeviceRouteReason = Schema.Literals([
  /** The tool acts on the owner's own screen or browser, so it runs where the owner is. */
  "user_surface",
  /** The host lacks the device and the caller has it. */
  "host_lacks_device",
  /** The host has the device and the tool is not about the owner's own surface. */
  "host_has_device",
  /** The caller is this host. */
  "caller_is_host",
  /** Neither side can run it; the tool reports a typed error instead of borrowing the host. */
  "no_device",
]);
export type TessDeviceRouteReason = typeof TessDeviceRouteReason.Type;

export const TessDeviceRouteDecision = Schema.Struct({
  operation: TessCallerDeviceOperation,
  target: TessDeviceTarget,
  reason: TessDeviceRouteReason,
  callerEnvironmentId: Schema.optionalKey(Schema.String),
});
export type TessDeviceRouteDecision = typeof TessDeviceRouteDecision.Type;

export const TessPendingConfirmation = Schema.Struct({
  confirmationId: TrimmedNonEmptyString,
  turnId: TrimmedNonEmptyString,
  callId: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  argumentsJson: Schema.String,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  actionFingerprint: TrimmedNonEmptyString,
  currentLayer: TessConfirmationLayer,
  layers: Schema.Array(TessConfirmationLayerPolicy),
  challenge: IdentityVerificationChallenge,
  verificationRequestId: Schema.NullOr(TrimmedNonEmptyString),
  summary: Schema.String,
  callingDevice: Schema.optionalKey(TessCallingDeviceCapabilities),
  assurance: Schema.optionalKey(TessConfirmationAssurance),
  createdAt: Schema.String,
});
export type TessPendingConfirmation = typeof TessPendingConfirmation.Type;

/** Trusted speaker evidence supplied by the input path; absent evidence never means owner. */
export const TessSpeakerSignal = Schema.Union([
  Schema.Struct({ type: Schema.Literal("typed_owner") }),
  Schema.Struct({
    type: Schema.Literal("voice"),
    isOwner: Schema.Boolean,
    source: Schema.Literals(["host_mic", "remote_client", "unknown"]),
  }),
  Schema.Struct({
    type: Schema.Literal("guest"),
    profileId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  }),
]);
export type TessSpeakerSignal = typeof TessSpeakerSignal.Type;

export const TessRuntimeTurnRequest = Schema.Struct({
  input: NonBlankString.check(Schema.isMaxLength(16_000)),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  emotionCue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  speakerSubject: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(180))),
  modelOverride: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  preferFast: Schema.optionalKey(Schema.Boolean),
  speaker: Schema.optionalKey(TessSpeakerSignal),
  /** Input channel used by runtime arbitration; typed text wins by default while it is being written. */
  channel: Schema.optionalKey(Schema.Literals(["typed", "voice"])),
  /** Marks overheard content. It is quarantined and never enters the model, memory, trace, or archive path. */
  quarantined: Schema.optionalKey(Schema.Boolean),
  /** Per-case operator override: hold this typed message behind voice work until unstashed or sent now. */
  stashed: Schema.optionalKey(Schema.Boolean),
  /** Per-case operator override: run this queued item before normal priority order. */
  sendNow: Schema.optionalKey(Schema.Boolean),
  callingDevice: Schema.optionalKey(TessCallingDeviceCapabilities),
});
export type TessRuntimeTurnRequest = typeof TessRuntimeTurnRequest.Type;

/** HTTP callers may supply context, but only trusted server input paths supply speaker evidence. */
export const TessRuntimeTurnHttpRequest = TessRuntimeTurnRequest.mapFields(
  Struct.omit(["speaker"]),
);
export type TessRuntimeTurnHttpRequest = typeof TessRuntimeTurnHttpRequest.Type;

const TessRuntimeFallbackPasskeyAssertion = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  clientDataJSON: TrimmedNonEmptyString,
  authenticatorData: TrimmedNonEmptyString,
  signature: TrimmedNonEmptyString,
});

export const TessRuntimeFallbackConfirmation = Schema.Struct({
  challengeId: TrimmedNonEmptyString,
  method: Schema.Literals(["passkey", "password", "password_totp"]),
  relyingPartyId: Schema.optionalKey(TrimmedNonEmptyString),
  password: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  totpCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
  passkeyAssertion: Schema.optionalKey(TessRuntimeFallbackPasskeyAssertion),
});
export type TessRuntimeFallbackConfirmation = typeof TessRuntimeFallbackConfirmation.Type;

export const TessRuntimeConfirmRequest = Schema.Struct({
  confirmationId: TrimmedNonEmptyString,
  approved: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  callerAttestation: Schema.optionalKey(IdentityVerificationAttestation),
  fallback: Schema.optionalKey(TessRuntimeFallbackConfirmation),
});
export type TessRuntimeConfirmRequest = typeof TessRuntimeConfirmRequest.Type;

export const TessRuntimeConfirmResponse = Schema.Struct({
  resolved: Schema.Boolean,
  refusal: Schema.NullOr(TessConfirmationRefusal),
  method: Schema.NullOr(TessConfirmationMethod),
  voice: Schema.NullOr(TessVoiceConfirmationResult),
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

export const TessRuntimeClientAction = Schema.Struct({
  type: Schema.Literal("open_thread"),
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
});
export type TessRuntimeClientAction = typeof TessRuntimeClientAction.Type;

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
    type: Schema.Literal("device_route"),
    turnId: Schema.String,
    callId: Schema.String,
    toolName: Schema.String,
    decision: TessDeviceRouteDecision,
  }),
  Schema.Struct({
    type: Schema.Literal("speech_direction"),
    turnId: Schema.String,
    direction: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280)),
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
    type: Schema.Literal("client_action"),
    turnId: Schema.String,
    action: TessRuntimeClientAction,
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
    action: Schema.String,
    actionFingerprint: Schema.String,
    currentLayer: TessConfirmationLayer,
    layers: Schema.Array(TessConfirmationLayerPolicy),
    challenge: IdentityVerificationChallenge,
    verificationRequestId: Schema.NullOr(Schema.String),
    summary: Schema.String,
    assurance: Schema.optionalKey(TessConfirmationAssurance),
  }),
  Schema.Struct({
    type: Schema.Literal("confirmation_layer_started"),
    turnId: Schema.String,
    confirmationId: Schema.String,
    callId: Schema.String,
    toolName: Schema.String,
    layer: TessConfirmationLayer,
    verificationRequestId: Schema.NullOr(Schema.String),
    action: Schema.String,
    challenge: IdentityVerificationChallenge,
    summary: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("confirmation_resolved"),
    turnId: Schema.String,
    confirmationId: Schema.String,
    callId: Schema.String,
    toolName: Schema.String,
    outcome: TessConfirmationOutcome,
    method: Schema.NullOr(TessConfirmationMethod),
    failureReason: Schema.NullOr(TessConfirmationFailureReason),
    layers: Schema.Array(TessConfirmationLayerTrace),
    detail: Schema.NullOr(Schema.String),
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

export const TessRuntimePortableActiveTurn = Schema.Struct({
  turnId: Schema.String,
  sessionId: Schema.String,
  inputPreview: Schema.String,
  partialText: Schema.optionalKey(Schema.String),
});
export type TessRuntimePortableActiveTurn = typeof TessRuntimePortableActiveTurn.Type;

export const TessRuntimePortableConversation = Schema.Struct({
  sessionId: Schema.String,
  messages: Schema.Array(TessTraceMessage),
  updatedAt: Schema.String,
});
export type TessRuntimePortableConversation = typeof TessRuntimePortableConversation.Type;

export const TessRuntimePortableState = Schema.Struct({
  conversations: Schema.Array(TessRuntimePortableConversation),
  pendingConfirmations: Schema.Array(TessPendingConfirmation),
  activeTurns: Schema.Array(TessRuntimePortableActiveTurn),
});
export type TessRuntimePortableState = typeof TessRuntimePortableState.Type;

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
  speaker_subject: Schema.optionalKey(Schema.String),
  quarantined: Schema.optionalKey(Schema.Boolean),
  started_at: Schema.String,
  first_token_ms: Schema.NullOr(Schema.Finite),
  first_sentence_ms: Schema.NullOr(Schema.Finite),
  total_ms: Schema.Finite,
});
export type TessTurnTraceMeta = typeof TessTurnTraceMeta.Type;

export const TessTurnConfirmationTrace = Schema.Struct({
  confirmationId: Schema.String,
  toolName: Schema.String,
  actionFingerprint: Schema.String,
  outcome: TessConfirmationOutcome,
  method: Schema.NullOr(TessConfirmationMethod),
  verificationMethod: Schema.NullOr(IdentityVerificationMethod),
  failureReason: Schema.NullOr(TessConfirmationFailureReason),
  layers: Schema.Array(TessConfirmationLayerTrace).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  decidedAt: Schema.String,
});
export type TessTurnConfirmationTrace = typeof TessTurnConfirmationTrace.Type;

export const TessTurnTrace = Schema.Struct({
  messages: Schema.Array(TessTraceMessage),
  tools: Schema.Array(TessTraceToolDefinition),
  confirmations: Schema.Array(TessTurnConfirmationTrace).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  meta: TessTurnTraceMeta,
});
export type TessTurnTrace = typeof TessTurnTrace.Type;

export const TessConversationSnapshot = Schema.Struct({
  sessionId: Schema.String,
  messages: Schema.Array(TessTraceMessage),
  updatedAt: Schema.String,
});
export type TessConversationSnapshot = typeof TessConversationSnapshot.Type;

/** Whether the configured subscription instance can actually serve Tess turns right now. */
export const TessRuntimeSubscriptionStatus = Schema.Struct({
  providerInstanceId: Schema.String,
  model: Schema.String,
  ready: Schema.Boolean,
  /** Why the instance cannot serve turns; null when it can. */
  detail: Schema.NullOr(Schema.String),
  /** Sessions holding a pre-warmed CLI session, so a turn skips cold startup. */
  warmSessionCount: Schema.Int,
});
export type TessRuntimeSubscriptionStatus = typeof TessRuntimeSubscriptionStatus.Type;

export const TESS_MEMORY_BUDGET_BYTES = 1024 ** 3;

export const TessMemoryProcess = Schema.Struct({
  pid: PositiveInt,
  parentPid: NonNegativeInt,
  name: Schema.String,
  residentBytes: NonNegativeInt,
});
export type TessMemoryProcess = typeof TessMemoryProcess.Type;

/** Resident memory across Tess's server process tree. `heaviestProcesses` is capped for the wire. */
export const TessMemoryBudgetStatus = Schema.Struct({
  sampledAt: NonNegativeInt,
  budgetBytes: NonNegativeInt,
  totalResidentBytes: NonNegativeInt,
  processCount: NonNegativeInt,
  overBudget: Schema.Boolean,
  biggestProcess: Schema.NullOr(TessMemoryProcess),
  heaviestProcesses: Schema.Array(TessMemoryProcess),
  error: Schema.NullOr(Schema.String),
});
export type TessMemoryBudgetStatus = typeof TessMemoryBudgetStatus.Type;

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
  subscription: TessRuntimeSubscriptionStatus,
  session: TessSessionStatus,
  memory: Schema.optionalKey(TessMemoryBudgetStatus),
});
export type TessRuntimeStatus = typeof TessRuntimeStatus.Type;

/** One session close, kept beside the turn traces so #7 can learn how long sessions run. */
export const TessSessionCloseTrace = Schema.Struct({
  kind: Schema.Literal("session_close"),
  thread_id: Schema.String,
  run_id: Schema.String,
  session_id: Schema.String,
  reason: TessSessionEndReason,
  closed_at: Schema.String,
  duration_ms: Schema.Finite,
  cleared_messages: Schema.Int,
  prewarmed: Schema.Boolean,
});
export type TessSessionCloseTrace = typeof TessSessionCloseTrace.Type;

export const TessRuntimeToolPolicy = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  riskLevel: TessToolRiskLevel,
});
export type TessRuntimeToolPolicy = typeof TessRuntimeToolPolicy.Type;

export const TessRuntimeRiskPolicyResponse = Schema.Struct({
  policy: Schema.Array(TessRiskPolicyEntry),
  tools: Schema.Array(TessRuntimeToolPolicy),
});
export type TessRuntimeRiskPolicyResponse = typeof TessRuntimeRiskPolicyResponse.Type;

export const TessRuntimeTracesResponse = Schema.Struct({
  traces: Schema.Array(TessTurnTrace),
});
export type TessRuntimeTracesResponse = typeof TessRuntimeTracesResponse.Type;

export const TessMemoryKind = Schema.Literals(["semantic", "episodic"]);
export type TessMemoryKind = typeof TessMemoryKind.Type;
export const TessMemoryLayer = Schema.Literals(["episodic", "semantic", "procedural", "profile"]);
export type TessMemoryLayer = typeof TessMemoryLayer.Type;

export const TessMemoryItem = Schema.Struct({
  id: Schema.String,
  kind: TessMemoryKind,
  text: Schema.String,
  scope: Schema.String,
  provenance: Schema.String,
  subject: Schema.String.check(Schema.isPattern(/^(?:owner|unknown|guest:[^\s:]+)$/)),
  layer: TessMemoryLayer,
  confidence: Schema.Finite,
  pinned: Schema.Boolean,
  created: Schema.Finite,
  revision: Schema.Int,
  supersededBy: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
});
export type TessMemoryItem = typeof TessMemoryItem.Type;

export const TessMemoryListResponse = Schema.Struct({
  memories: Schema.Array(TessMemoryItem),
});
export type TessMemoryListResponse = typeof TessMemoryListResponse.Type;

export const TessMemorySaveRequest = Schema.Struct({
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  kind: Schema.optionalKey(TessMemoryKind),
  layer: Schema.optionalKey(TessMemoryLayer),
  provenance: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  scope: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  confidence: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  subject: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^(?:owner|unknown|guest:[^\s:]+)$/)),
  ),
});
export type TessMemorySaveRequest = typeof TessMemorySaveRequest.Type;

export const TessMemorySaveResponse = Schema.Struct({
  id: Schema.String,
});
export type TessMemorySaveResponse = typeof TessMemorySaveResponse.Type;

export const TessMemoryEditRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
});
export type TessMemoryEditRequest = typeof TessMemoryEditRequest.Type;

export const TessMemoryCorrectRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  provenance: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type TessMemoryCorrectRequest = typeof TessMemoryCorrectRequest.Type;

export const TessMemoryMutationResponse = Schema.Struct({
  updated: Schema.Boolean,
});
export type TessMemoryMutationResponse = typeof TessMemoryMutationResponse.Type;

export const TessMemoryPinRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  pinned: Schema.Boolean,
});
export type TessMemoryPinRequest = typeof TessMemoryPinRequest.Type;

export const TessMemoryForgetSelector = Schema.Union([
  Schema.Struct({ type: Schema.Literal("id"), id: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("query"),
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  }),
  Schema.Struct({ type: Schema.Literal("all") }),
]);
export type TessMemoryForgetSelector = typeof TessMemoryForgetSelector.Type;

export const TessMemoryForgetRequest = Schema.Struct({
  selector: TessMemoryForgetSelector,
  phase: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("preview") }),
    Schema.Struct({ phase: Schema.Literal("confirm"), token: TrimmedNonEmptyString }),
  ]),
});
export type TessMemoryForgetRequest = typeof TessMemoryForgetRequest.Type;

export const TessMemoryForgetResponse = Schema.Union([
  Schema.Struct({
    phase: Schema.Literal("preview"),
    token: Schema.String,
    count: Schema.Int,
    matches: Schema.Array(Schema.Struct({ id: Schema.String, snippet: Schema.String })),
  }),
  Schema.Struct({ phase: Schema.Literal("confirm"), deleted: Schema.Int }),
]);
export type TessMemoryForgetResponse = typeof TessMemoryForgetResponse.Type;

export const TessPersonalMemoryAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("alias_add"),
    phrase: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    entityId: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    scope: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
    subject: Schema.String.check(Schema.isPattern(/^(?:owner|unknown|guest:[^\s:]+)$/)),
    sourceId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("alias_remove"), id: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("never_say_add"),
    phrase: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
    sourceId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("never_say_remove"), id: TrimmedNonEmptyString }),
]);
export type TessPersonalMemoryAction = typeof TessPersonalMemoryAction.Type;
export const TessPersonalMemoryState = Schema.Struct({
  card: Schema.Struct({ text: Schema.String, bytes: Schema.Int }),
  aliases: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      phrase: Schema.String,
      entityId: Schema.String,
      scope: Schema.String,
      subject: Schema.String,
      sourceId: Schema.String,
      created: Schema.Number,
    }),
  ),
  neverSay: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      phrase: Schema.String,
      sourceId: Schema.String,
      created: Schema.Number,
    }),
  ),
});
export type TessPersonalMemoryState = typeof TessPersonalMemoryState.Type;
export const TessPersonalMemoryEvent = Schema.Struct({
  type: Schema.Literal("personal_memory_changed"),
});
export type TessPersonalMemoryEvent = typeof TessPersonalMemoryEvent.Type;

/** Owner-controlled export of inspectable local memory state; no provider or remote service is involved. */
export const TessMemoryExportResponse = Schema.Struct({
  generatedAt: Schema.Finite,
  memories: Schema.Array(TessMemoryItem),
  personalMemory: TessPersonalMemoryState,
});
export type TessMemoryExportResponse = typeof TessMemoryExportResponse.Type;

export const TessDreamSummary = Schema.Struct({
  id: Schema.String,
  created: Schema.Number,
  model: Schema.String,
  status: Schema.String,
});
export type TessDreamSummary = typeof TessDreamSummary.Type;
export const TessDreamJournal = Schema.Struct({
  id: Schema.String,
  created: Schema.Number,
  model: Schema.String,
  status: Schema.String,
  changes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      operation: Schema.String,
      subject: Schema.String,
      scope: Schema.String,
      text: Schema.String,
      reason: Schema.String,
      layer: Schema.String,
      sources: Schema.Array(Schema.Struct({ id: Schema.String, revision: Schema.Number })),
      targetId: Schema.NullOr(Schema.String),
      targetRevision: Schema.NullOr(Schema.Number),
      previousText: Schema.NullOr(Schema.String),
      status: Schema.String,
      resultId: Schema.NullOr(Schema.String),
    }),
  ),
});
export type TessDreamJournal = typeof TessDreamJournal.Type;
export const TessDreamAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("accept"), changeId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("reject"), changeId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("rollback"), dreamId: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("run"),
    force: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  }),
  Schema.Struct({ type: Schema.Literal("cancel") }),
]);
export type TessDreamAction = typeof TessDreamAction.Type;
export const TessDreamRunResult = Schema.Struct({
  status: Schema.Literals(["completed", "skipped", "failed", "cancelled"]),
  reason: Schema.NullOr(Schema.String),
  dreamId: Schema.NullOr(Schema.String),
  proposals: Schema.Int,
  model: Schema.NullOr(Schema.String),
});
export type TessDreamRunResult = typeof TessDreamRunResult.Type;
export const TessDreamActionResponse = Schema.Union([
  Schema.Struct({ updated: Schema.Boolean }),
  Schema.Struct({ cancelled: Schema.Boolean }),
  TessDreamRunResult,
]);
export type TessDreamActionResponse = typeof TessDreamActionResponse.Type;
export const TessDreamEvent = Schema.Struct({ type: Schema.Literal("dream_changed") });
export type TessDreamEvent = typeof TessDreamEvent.Type;
export const TessDreamSettings = Schema.Struct({
  enabled: Schema.Boolean,
  allowRemote: Schema.Boolean,
  idleMs: Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 86_400_000 })),
  intervalMs: Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 604_800_000 })),
  dailyInputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 10_000_000 })),
  outputTokens: Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 8192 })),
});
export type TessDreamSettings = typeof TessDreamSettings.Type;
export const TessDreamControlState = Schema.Struct({
  settings: TessDreamSettings,
  status: Schema.String,
  usedInputBytes: Schema.Int,
  lastStarted: Schema.NullOr(Schema.Number),
  lastModel: Schema.NullOr(Schema.String),
});
export type TessDreamControlState = typeof TessDreamControlState.Type;

export const TessIntentDecisionKind = Schema.Literals(["act", "ignore", "ask"]);
export type TessIntentDecisionKind = typeof TessIntentDecisionKind.Type;

export const TessIntentDecisionRequest = Schema.Struct({
  input: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  transcript: Schema.Array(Schema.String.check(Schema.isMaxLength(1_000))).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as ReadonlyArray<string>)),
  ),
  wakeWordDetected: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  context: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
});
export type TessIntentDecisionRequest = typeof TessIntentDecisionRequest.Type;

export const TessIntentDecisionResponse = Schema.Struct({
  decision: TessIntentDecisionKind,
  reason: Schema.String,
  confidence: Schema.Finite,
});
export type TessIntentDecisionResponse = typeof TessIntentDecisionResponse.Type;

export const TessProactiveSuggestion = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  createdAt: Schema.String,
  source: Schema.String,
  dismissedAt: Schema.NullOr(Schema.String),
});
export type TessProactiveSuggestion = typeof TessProactiveSuggestion.Type;

export const TessProactiveSuggestionsResponse = Schema.Struct({
  enabled: Schema.Boolean,
  suggestions: Schema.Array(TessProactiveSuggestion),
  rateLimitedUntil: Schema.NullOr(Schema.String),
});
export type TessProactiveSuggestionsResponse = typeof TessProactiveSuggestionsResponse.Type;

export const TessProactiveEvaluateRequest = Schema.Struct({
  input: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  liveActivity: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type TessProactiveEvaluateRequest = typeof TessProactiveEvaluateRequest.Type;

export const TessProactiveEvaluateResponse = Schema.Struct({
  enabled: Schema.Boolean,
  rateLimited: Schema.Boolean,
  suggestion: Schema.NullOr(TessProactiveSuggestion),
});
export type TessProactiveEvaluateResponse = typeof TessProactiveEvaluateResponse.Type;

export const TessProactiveSuggestionActionRequest = Schema.Struct({
  suggestionId: TrimmedNonEmptyString,
});
export type TessProactiveSuggestionActionRequest = typeof TessProactiveSuggestionActionRequest.Type;

export const TessProactiveSuggestionActionResponse = Schema.Struct({
  updated: Schema.Boolean,
  suggestion: Schema.NullOr(TessProactiveSuggestion),
});
export type TessProactiveSuggestionActionResponse =
  typeof TessProactiveSuggestionActionResponse.Type;

export const TessProactiveEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("suggestion_created"),
    suggestion: TessProactiveSuggestion,
  }),
  Schema.Struct({
    type: Schema.Literal("suggestion_dismissed"),
    suggestion: TessProactiveSuggestion,
  }),
  Schema.Struct({
    type: Schema.Literal("suggestion_restored"),
    suggestion: TessProactiveSuggestion,
  }),
]);
export type TessProactiveEvent = typeof TessProactiveEvent.Type;

export const TessMemoryEvent = Schema.Struct({
  type: Schema.Literal("memories_changed"),
  reason: Schema.Literals(["saved", "edited", "pinned", "forgotten", "dreamed"]),
  memoryId: Schema.NullOr(Schema.String),
  deleted: Schema.optionalKey(Schema.Int),
});
export type TessMemoryEvent = typeof TessMemoryEvent.Type;

export const TessRuntimeCapability = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  method: Schema.Literals(["GET", "POST", "SSE"]),
  path: Schema.String,
  reverseAction: Schema.NullOr(Schema.String),
  destructive: Schema.Boolean,
});
export type TessRuntimeCapability = typeof TessRuntimeCapability.Type;
export const TessRuntimeCapabilitiesResponse = Schema.Struct({
  capabilities: Schema.Array(TessRuntimeCapability),
});
export type TessRuntimeCapabilitiesResponse = typeof TessRuntimeCapabilitiesResponse.Type;

/** The memory/personalization control surface the UI can expose without probing implementation details. */
export const TESS_RUNTIME_CAPABILITIES: ReadonlyArray<TessRuntimeCapability> = [
  {
    id: "memory.browse_search",
    description: "Browse and locally search memories by text, scope, and subject.",
    method: "GET",
    path: TESS_RUNTIME_MEMORY_PATH,
    reverseAction: null,
    destructive: false,
  },
  {
    id: "memory.save",
    description: "Save an explicit memory with provenance, layer, scope, and subject.",
    method: "POST",
    path: TESS_RUNTIME_MEMORY_PATH,
    reverseAction: "memory.forget",
    destructive: false,
  },
  {
    id: "memory.edit",
    description: "Edit the current memory text; use correction to retain the previous value.",
    method: "POST",
    path: TESS_RUNTIME_MEMORY_EDIT_PATH,
    reverseAction: "memory.correct",
    destructive: false,
  },
  {
    id: "memory.correct",
    description:
      "Correct a memory at an expected revision; the superseded value remains inspectable.",
    method: "POST",
    path: TESS_RUNTIME_MEMORY_CORRECT_PATH,
    reverseAction: "memory.correct",
    destructive: false,
  },
  {
    id: "memory.pin",
    description: "Pin or unpin a memory in local recall.",
    method: "POST",
    path: TESS_RUNTIME_MEMORY_PIN_PATH,
    reverseAction: "memory.pin",
    destructive: false,
  },
  {
    id: "memory.forget",
    description:
      "Preview then confirm deletion of one memory, matching memories, or all stored memories and linked derivatives.",
    method: "POST",
    path: TESS_RUNTIME_MEMORY_FORGET_PATH,
    reverseAction: null,
    destructive: true,
  },
  {
    id: "memory.export",
    description: "Export local memory, profile-card, alias, and never-say state as JSON.",
    method: "GET",
    path: TESS_RUNTIME_MEMORY_EXPORT_PATH,
    reverseAction: null,
    destructive: false,
  },
  {
    id: "personal.card_aliases_never_say",
    description:
      "Inspect and edit the dated profile-card inputs, scoped aliases, and never-say rules.",
    method: "POST",
    path: TESS_RUNTIME_PERSONAL_MEMORY_PATH,
    reverseAction: "personal.remove",
    destructive: false,
  },
  {
    id: "dreams.review",
    description: "List dream runs and inspect every sourced proposed change.",
    method: "GET",
    path: TESS_RUNTIME_DREAMS_PATH,
    reverseAction: null,
    destructive: false,
  },
  {
    id: "dreams.accept_reject_rollback",
    description:
      "Accept or reject one dream change, or roll back a whole dream while results are unchanged.",
    method: "POST",
    path: TESS_RUNTIME_DREAMS_PATH,
    reverseAction: "dreams.accept_reject_rollback",
    destructive: false,
  },
  {
    id: "dreams.run_cancel",
    description: "Run bounded dream consolidation or cancel the active run.",
    method: "POST",
    path: TESS_RUNTIME_DREAMS_PATH,
    reverseAction: "dreams.run_cancel",
    destructive: false,
  },
  {
    id: "dreams.settings",
    description:
      "Inspect and change the off switch, remote permission, idle requirement, rate limit, and budgets.",
    method: "POST",
    path: TESS_RUNTIME_DREAM_SETTINGS_PATH,
    reverseAction: "dreams.settings",
    destructive: false,
  },
  {
    id: "memory.events",
    description: "Subscribe to memory change events.",
    method: "SSE",
    path: TESS_RUNTIME_MEMORY_EVENTS_PATH,
    reverseAction: null,
    destructive: false,
  },
  {
    id: "personal.events",
    description: "Subscribe to profile-card, alias, and never-say events.",
    method: "SSE",
    path: TESS_RUNTIME_PERSONAL_MEMORY_EVENTS_PATH,
    reverseAction: null,
    destructive: false,
  },
  {
    id: "dreams.events",
    description: "Subscribe to dream journal, settings, and run status events.",
    method: "SSE",
    path: TESS_RUNTIME_DREAMS_EVENTS_PATH,
    reverseAction: null,
    destructive: false,
  },
];

export const TessAnswerLength = Schema.Literals(["short", "balanced", "detailed"]);
export type TessAnswerLength = typeof TessAnswerLength.Type;

export const TessOwnerProfile = Schema.Struct({
  preferredAnswerLength: Schema.NullOr(TessAnswerLength),
  tone: Schema.NullOr(Schema.String.check(Schema.isMaxLength(80))),
  names: Schema.Record(Schema.String, Schema.String),
  vocabulary: Schema.Array(Schema.String.check(Schema.isMaxLength(160))),
  likes: Schema.Array(Schema.String.check(Schema.isMaxLength(160))),
  dislikes: Schema.Array(Schema.String.check(Schema.isMaxLength(160))),
});
export type TessOwnerProfile = typeof TessOwnerProfile.Type;

export const TessStoredOwnerProfile = Schema.Struct({
  profile: TessOwnerProfile,
  revision: Schema.Int,
  updatedAt: Schema.String,
});
export type TessStoredOwnerProfile = typeof TessStoredOwnerProfile.Type;

export const TessProfileResponse = Schema.Struct({
  profile: TessStoredOwnerProfile,
});
export type TessProfileResponse = typeof TessProfileResponse.Type;

export const TessProfileUpdateRequest = Schema.Struct({
  preferredAnswerLength: Schema.optionalKey(Schema.NullOr(TessAnswerLength)),
  tone: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(80)))),
  names: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  vocabulary: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(160)))),
  likes: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(160)))),
  dislikes: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(160)))),
});
export type TessProfileUpdateRequest = typeof TessProfileUpdateRequest.Type;

export const TessProfileEvent = Schema.Struct({
  type: Schema.Literal("profile_changed"),
  reason: Schema.Literals(["updated", "reset", "learned"]),
  profile: TessStoredOwnerProfile,
});
export type TessProfileEvent = typeof TessProfileEvent.Type;

export const TessLiveActivityKind = Schema.Literals([
  "thread_focus",
  "thread_updated",
  "agent_started",
  "agent_finished",
  "turn_completed",
  "turn_failed",
  "ci_passing",
  "ci_failing",
  "ci_pending",
]);
export type TessLiveActivityKind = typeof TessLiveActivityKind.Type;

export const TessLiveActivityItem = Schema.Struct({
  id: Schema.String,
  kind: TessLiveActivityKind,
  summary: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(Schema.String),
  occurredAt: Schema.String,
  sequence: Schema.Int,
  dismissedAt: Schema.NullOr(Schema.String),
});
export type TessLiveActivityItem = typeof TessLiveActivityItem.Type;

export const TessLiveActivityState = Schema.Struct({
  enabled: Schema.Boolean,
  focusedThreadId: Schema.NullOr(Schema.String),
  focusedProjectId: Schema.NullOr(Schema.String),
  runningAgents: Schema.Int,
  items: Schema.Array(TessLiveActivityItem),
});
export type TessLiveActivityState = typeof TessLiveActivityState.Type;

export const TessLiveActivityStateResponse = Schema.Struct({
  state: TessLiveActivityState,
});
export type TessLiveActivityStateResponse = typeof TessLiveActivityStateResponse.Type;

export const TessLiveActivitySetEnabledRequest = Schema.Struct({
  enabled: Schema.Boolean,
});
export type TessLiveActivitySetEnabledRequest = typeof TessLiveActivitySetEnabledRequest.Type;

export const TessLiveActivityActionRequest = Schema.Struct({
  activityId: TrimmedNonEmptyString,
});
export type TessLiveActivityActionRequest = typeof TessLiveActivityActionRequest.Type;

export const TessLiveActivityActionResponse = Schema.Struct({
  updated: Schema.Boolean,
  item: Schema.NullOr(TessLiveActivityItem),
});
export type TessLiveActivityActionResponse = typeof TessLiveActivityActionResponse.Type;

export const TessLiveActivityEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("activity_created"), item: TessLiveActivityItem }),
  Schema.Struct({ type: Schema.Literal("activity_dismissed"), item: TessLiveActivityItem }),
  Schema.Struct({ type: Schema.Literal("activity_restored"), item: TessLiveActivityItem }),
  Schema.Struct({ type: Schema.Literal("state_changed"), state: TessLiveActivityState }),
]);
export type TessLiveActivityEvent = typeof TessLiveActivityEvent.Type;

export const TessContextPreviewRequest = Schema.Struct({
  input: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  mode: Schema.optionalKey(Schema.Literals(["voice", "chat", "briefing"])),
});
export type TessContextPreviewRequest = typeof TessContextPreviewRequest.Type;

export const TessContextPreviewResponse = Schema.Struct({
  text: Schema.String,
  retentionOk: Schema.Boolean,
  memoryIds: Schema.Array(Schema.String),
  projectIds: Schema.Array(Schema.String),
  threadIds: Schema.Array(Schema.String),
  assemblyMs: Schema.Finite,
  sourceBytes: Schema.Int,
});
export type TessContextPreviewResponse = typeof TessContextPreviewResponse.Type;

export const TessSessionArchiveSummary = Schema.Struct({
  sessionId: Schema.String,
  logicalSessionId: Schema.String,
  state: Schema.Literals(["active", "ended"]),
  startedAt: Schema.String,
  updatedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
  endReason: Schema.NullOr(TessSessionEndReason),
  summary: Schema.NullOr(Schema.String),
  /** Raw retention reverse: pinning keeps exact messages and traces until unpinned. */
  pinnedRaw: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Set when exact content has been replaced by the written summary. */
  compactedAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  rawRetentionExpiresAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** True while raw content is retained because the pre-compaction dream has not completed. */
  dreamPending: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  dreamAttempts: Schema.Int.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  dreamNextRetryAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  messageCount: Schema.Int,
  traceCount: Schema.Int,
});
export type TessSessionArchiveSummary = typeof TessSessionArchiveSummary.Type;

export const TessSessionArchiveRecord = Schema.Struct({
  ...TessSessionArchiveSummary.fields,
  messages: Schema.Array(TessTraceMessage),
  traces: Schema.Array(TessTurnTrace),
});
export type TessSessionArchiveRecord = typeof TessSessionArchiveRecord.Type;

export const TessSessionArchiveListResponse = Schema.Struct({
  sessions: Schema.Array(TessSessionArchiveSummary),
});
export type TessSessionArchiveListResponse = typeof TessSessionArchiveListResponse.Type;

export const TessSessionArchiveReadResponse = Schema.Struct({
  session: TessSessionArchiveRecord,
});
export type TessSessionArchiveReadResponse = typeof TessSessionArchiveReadResponse.Type;

export const TessSessionArchiveDeleteRequest = Schema.Struct({
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type TessSessionArchiveDeleteRequest = typeof TessSessionArchiveDeleteRequest.Type;

export const TessSessionArchiveDeleteResponse = Schema.Struct({
  deleted: Schema.Boolean,
});
export type TessSessionArchiveDeleteResponse = typeof TessSessionArchiveDeleteResponse.Type;

export const TessSessionArchiveEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session_saved"), session: TessSessionArchiveSummary }),
  Schema.Struct({ type: Schema.Literal("session_archived"), session: TessSessionArchiveSummary }),
  Schema.Struct({ type: Schema.Literal("session_deleted"), sessionId: Schema.String }),
]);
export type TessSessionArchiveEvent = typeof TessSessionArchiveEvent.Type;

export const TessSessionArchivePinRequest = Schema.Struct({
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  pinned: Schema.Boolean,
});
export type TessSessionArchivePinRequest = typeof TessSessionArchivePinRequest.Type;
export const TessSessionArchivePinResponse = Schema.Struct({
  updated: Schema.Boolean,
  session: TessSessionArchiveSummary,
});
export type TessSessionArchivePinResponse = typeof TessSessionArchivePinResponse.Type;
export const TessSessionArchiveCompactResponse = Schema.Struct({
  scanned: Schema.Int,
  compacted: Schema.Int,
  skippedPinned: Schema.Int,
  hookTimedOut: Schema.Boolean,
});
export type TessSessionArchiveCompactResponse = typeof TessSessionArchiveCompactResponse.Type;

/** Priority for typed drafts and heard voice prompts. One turn runs at a time in every mode. */
export const TessTurnQueuePriority = Schema.Literals(["typed_first", "voice_first"]);
export type TessTurnQueuePriority = typeof TessTurnQueuePriority.Type;
export const TessTurnQueueChannel = Schema.Literals(["typed", "voice"]);
export type TessTurnQueueChannel = typeof TessTurnQueueChannel.Type;
export const TessTurnQueueEntry = Schema.Struct({
  queueId: Schema.String,
  sessionId: Schema.String,
  channel: TessTurnQueueChannel,
  inputPreview: Schema.String,
  status: Schema.Literals(["queued", "running"]),
  stashed: Schema.Boolean,
  sendNow: Schema.Boolean,
  position: Schema.Int,
  enqueuedAt: Schema.String,
});
export type TessTurnQueueEntry = typeof TessTurnQueueEntry.Type;
export const TessTurnQueueState = Schema.Struct({
  priority: TessTurnQueuePriority,
  activeTurnId: Schema.NullOr(Schema.String),
  entries: Schema.Array(TessTurnQueueEntry),
});
export type TessTurnQueueState = typeof TessTurnQueueState.Type;
export const TessTurnQueueStateResponse = Schema.Struct({ state: TessTurnQueueState });
export type TessTurnQueueStateResponse = typeof TessTurnQueueStateResponse.Type;
export const TessTurnQueueActionRequest = Schema.Struct({
  action: Schema.Literals(["cancel", "send_now", "stash", "unstash", "move_up", "move_down"]),
  queueId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type TessTurnQueueActionRequest = typeof TessTurnQueueActionRequest.Type;
export const TessTurnQueuePriorityRequest = Schema.Struct({
  priority: TessTurnQueuePriority,
});
export type TessTurnQueuePriorityRequest = typeof TessTurnQueuePriorityRequest.Type;
export const TessTurnQueueEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("queue_changed"), state: TessTurnQueueState }),
  Schema.Struct({ type: Schema.Literal("queue_item_cancelled"), queueId: Schema.String }),
]);
export type TessTurnQueueEvent = typeof TessTurnQueueEvent.Type;

export const TessDelegatedNotificationKind = Schema.Literals([
  "finished",
  "failed",
  "needs_input",
  "question",
  "parked",
]);
export type TessDelegatedNotificationKind = typeof TessDelegatedNotificationKind.Type;
export const TessDelegatedNotification = Schema.Struct({
  id: Schema.String,
  kind: TessDelegatedNotificationKind,
  dedupeKey: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  taskId: Schema.NullOr(Schema.String),
  momentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  summary: Schema.String,
  createdAt: Schema.String,
  deliveredAt: Schema.NullOr(Schema.String),
});
export type TessDelegatedNotification = typeof TessDelegatedNotification.Type;
export const TessNotificationQueueState = Schema.Struct({
  muted: Schema.Boolean,
  items: Schema.Array(TessDelegatedNotification),
  rateLimitedUntil: Schema.NullOr(Schema.String),
});
export type TessNotificationQueueState = typeof TessNotificationQueueState.Type;
export const TessNotificationQueueResponse = Schema.Struct({ state: TessNotificationQueueState });
export type TessNotificationQueueResponse = typeof TessNotificationQueueResponse.Type;
export const TessNotificationMuteRequest = Schema.Struct({ muted: Schema.Boolean });
export type TessNotificationMuteRequest = typeof TessNotificationMuteRequest.Type;
export const TessVoiceParkRequest = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  moment_id: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(160)))),
});
export type TessVoiceParkRequest = typeof TessVoiceParkRequest.Type;
export const TessVoiceParkResponse = Schema.Struct({
  parked: Schema.Literal(true),
  state: TessNotificationQueueState,
});
export type TessVoiceParkResponse = typeof TessVoiceParkResponse.Type;
export const TessNotificationEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("notification_queued"), item: TessDelegatedNotification }),
  Schema.Struct({
    type: Schema.Literal("notification_batch_due"),
    items: Schema.Array(TessDelegatedNotification),
  }),
  Schema.Struct({
    type: Schema.Literal("notifications_changed"),
    state: TessNotificationQueueState,
  }),
]);
export type TessNotificationEvent = typeof TessNotificationEvent.Type;

export const TessOverheardStatus = Schema.Literals(["pending", "saved", "erased"]);
export type TessOverheardStatus = typeof TessOverheardStatus.Type;
export const TessOverheardItem = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  status: TessOverheardStatus,
  snippet: Schema.String,
  token: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  provenance: Schema.String,
});
export type TessOverheardItem = typeof TessOverheardItem.Type;
export const TessOverheardListResponse = Schema.Struct({ items: Schema.Array(TessOverheardItem) });
export type TessOverheardListResponse = typeof TessOverheardListResponse.Type;
export const TessOverheardQuarantineRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  provenance: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
});
export type TessOverheardQuarantineRequest = typeof TessOverheardQuarantineRequest.Type;

export const TessOverheardActionRequest = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  action: Schema.Literals(["save", "erase"]),
});
export type TessOverheardActionRequest = typeof TessOverheardActionRequest.Type;
export const TessOverheardEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("overheard_quarantined"), item: TessOverheardItem }),
  Schema.Struct({ type: Schema.Literal("overheard_saved"), item: TessOverheardItem }),
  Schema.Struct({ type: Schema.Literal("overheard_erased"), item: TessOverheardItem }),
]);
export type TessOverheardEvent = typeof TessOverheardEvent.Type;

export const TessEraseStorePreview = Schema.Struct({
  storeId: Schema.String,
  label: Schema.String,
  itemCount: Schema.Int,
  detail: Schema.String,
});
export type TessEraseStorePreview = typeof TessEraseStorePreview.Type;
export const TessEraseRequest = Schema.Struct({
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  incidentId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  overheardId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  tokens: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(240))).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as ReadonlyArray<string>)),
  ),
  phase: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("preview") }),
    Schema.Struct({ phase: Schema.Literal("confirm"), token: TrimmedNonEmptyString }),
  ]),
});
export type TessEraseRequest = typeof TessEraseRequest.Type;
export const TessEraseVerification = Schema.Struct({
  storeId: Schema.String,
  passed: Schema.Boolean,
  detail: Schema.String,
});
export type TessEraseVerification = typeof TessEraseVerification.Type;
export const TessEraseResponse = Schema.Union([
  Schema.Struct({
    phase: Schema.Literal("preview"),
    token: Schema.String,
    incidentId: Schema.String,
    stores: Schema.Array(TessEraseStorePreview),
    warning: Schema.String,
  }),
  Schema.Struct({
    phase: Schema.Literal("confirm"),
    incidentId: Schema.String,
    erasedStores: Schema.Array(TessEraseStorePreview),
    verification: Schema.Array(TessEraseVerification),
    tombstone: Schema.String,
    freshSessionId: Schema.String,
    cloudLimit: Schema.String,
  }),
]);
export type TessEraseResponse = typeof TessEraseResponse.Type;
export const TessErasureTombstone = Schema.Struct({
  incidentId: Schema.String,
  erasedAt: Schema.String,
  note: Schema.String,
  stores: Schema.Array(Schema.String),
  verificationPassed: Schema.Boolean,
  cloudLimit: Schema.String,
});
export type TessErasureTombstone = typeof TessErasureTombstone.Type;
export const TessErasureTombstonesResponse = Schema.Struct({
  tombstones: Schema.Array(TessErasureTombstone),
});
export type TessErasureTombstonesResponse = typeof TessErasureTombstonesResponse.Type;
export const TessErasureEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("erasure_completed"), tombstone: TessErasureTombstone }),
  Schema.Struct({
    type: Schema.Literal("erasure_tombstone_replicated"),
    tombstone: TessErasureTombstone,
  }),
]);
export type TessErasureEvent = typeof TessErasureEvent.Type;

export const TessActivityPermissionState = Schema.Literals([
  "granted",
  "missing",
  "unsupported",
  "unknown",
]);
export type TessActivityPermissionState = typeof TessActivityPermissionState.Type;

export const TessActivityCaptureSource = Schema.Literals(["accessibility", "app_only", "fixture"]);
export type TessActivityCaptureSource = typeof TessActivityCaptureSource.Type;

/** One deduplicated foreground-window observation. URLs are split so query strings never persist. */
export const TessActivityTimelineEntry = Schema.Struct({
  id: Schema.String,
  occurredAt: Schema.String,
  lastSeenAt: Schema.String,
  dwellMs: Schema.Int,
  appName: Schema.String,
  bundleId: Schema.NullOr(Schema.String),
  windowTitle: Schema.NullOr(Schema.String),
  urlHost: Schema.NullOr(Schema.String),
  urlPath: Schema.NullOr(Schema.String),
  source: TessActivityCaptureSource,
});
export type TessActivityTimelineEntry = typeof TessActivityTimelineEntry.Type;

export const TessActivitySettings = Schema.Struct({
  enabled: Schema.Boolean,
  pausedUntil: Schema.NullOr(Schema.String),
  excludedApps: Schema.Array(Schema.String),
  retentionDays: Schema.Int,
});
export type TessActivitySettings = typeof TessActivitySettings.Type;

export const TessActivityStatus = Schema.Struct({
  settings: TessActivitySettings,
  recording: Schema.Boolean,
  permission: TessActivityPermissionState,
  permissionDetail: Schema.NullOr(Schema.String),
  storageBytes: Schema.Int,
  eventCount: Schema.Int,
  lastEventAt: Schema.NullOr(Schema.String),
  lastWriteAt: Schema.NullOr(Schema.String),
  latestActivity: Schema.NullOr(TessActivityTimelineEntry),
  nowText: Schema.NullOr(Schema.String),
  recentText: Schema.NullOr(Schema.String),
  lastRollupAt: Schema.NullOr(Schema.String),
  rollupCount: Schema.Int,
});
export type TessActivityStatus = typeof TessActivityStatus.Type;

export const TessActivityStatusResponse = Schema.Struct({
  status: TessActivityStatus,
});
export type TessActivityStatusResponse = typeof TessActivityStatusResponse.Type;

export const TessActivityListRequest = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
});
export type TessActivityListRequest = typeof TessActivityListRequest.Type;

export const TessActivityListResponse = Schema.Struct({
  entries: Schema.Array(TessActivityTimelineEntry),
});
export type TessActivityListResponse = typeof TessActivityListResponse.Type;

export const TessActivityPauseRequest = Schema.Struct({
  durationMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 })),
  ),
});
export type TessActivityPauseRequest = typeof TessActivityPauseRequest.Type;

export const TessActivityEnabledRequest = Schema.Struct({
  enabled: Schema.Boolean,
});
export type TessActivityEnabledRequest = typeof TessActivityEnabledRequest.Type;

export const TessActivityRetentionRequest = Schema.Struct({
  retentionDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
});
export type TessActivityRetentionRequest = typeof TessActivityRetentionRequest.Type;

export const TessActivityAppRuleRequest = Schema.Struct({
  app: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type TessActivityAppRuleRequest = typeof TessActivityAppRuleRequest.Type;

export const TessActivityDeleteRequest = Schema.Struct({
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  all: Schema.optionalKey(Schema.Boolean),
});
export type TessActivityDeleteRequest = typeof TessActivityDeleteRequest.Type;

export const TessActivityDeleteResponse = Schema.Struct({
  deleted: Schema.Int,
});
export type TessActivityDeleteResponse = typeof TessActivityDeleteResponse.Type;

export const TessActivityDeepLookRequest = Schema.Struct({
  keep: Schema.optionalKey(Schema.Boolean),
  maxChars: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 12_000 })),
  ),
});
export type TessActivityDeepLookRequest = typeof TessActivityDeepLookRequest.Type;

export const TessActivityDeepLookCapture = Schema.Struct({
  capturedAt: Schema.String,
  appName: Schema.NullOr(Schema.String),
  bundleId: Schema.NullOr(Schema.String),
  windowTitle: Schema.NullOr(Schema.String),
  urlHost: Schema.NullOr(Schema.String),
  urlPath: Schema.NullOr(Schema.String),
  source: Schema.Literals(["accessibility", "screenshot_ocr", "unavailable"]),
  accessibilityText: Schema.NullOr(Schema.String),
  ocrText: Schema.NullOr(Schema.String),
  screenshotUsed: Schema.Boolean,
  secureInputSkipped: Schema.Boolean,
  permission: TessActivityPermissionState,
  truncated: Schema.Boolean,
});
export type TessActivityDeepLookCapture = typeof TessActivityDeepLookCapture.Type;

export const TessActivityDeepLookResponse = Schema.Struct({
  capture: TessActivityDeepLookCapture,
  kept: Schema.Boolean,
  memoryId: Schema.NullOr(Schema.String),
});
export type TessActivityDeepLookResponse = typeof TessActivityDeepLookResponse.Type;

export const TessActivityRollupResponse = Schema.Struct({
  created: Schema.Boolean,
  summary: Schema.NullOr(Schema.String),
  memoryId: Schema.NullOr(Schema.String),
  eventCount: Schema.Int,
});
export type TessActivityRollupResponse = typeof TessActivityRollupResponse.Type;

export const TessActivityEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("activity_recorded"), entry: TessActivityTimelineEntry }),
  Schema.Struct({ type: Schema.Literal("activity_deleted"), deleted: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("settings_changed"), settings: TessActivitySettings }),
  Schema.Struct({
    type: Schema.Literal("deep_look_completed"),
    capture: TessActivityDeepLookCapture,
  }),
  Schema.Struct({
    type: Schema.Literal("rollup_completed"),
    summary: Schema.String,
    memoryId: Schema.NullOr(Schema.String),
  }),
]);
export type TessActivityEvent = typeof TessActivityEvent.Type;
