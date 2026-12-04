import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  TESS_MIND_SWE_MODEL,
  TESS_MIND_SWE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
} from "./tessMind.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const TESS_RUNTIME_STATUS_PATH = "/api/tess/runtime/status";
export const TESS_RUNTIME_TURN_PATH = "/api/tess/runtime/turn";
export const TESS_RUNTIME_CONFIRM_PATH = "/api/tess/runtime/confirm";
export const TESS_RUNTIME_ABORT_PATH = "/api/tess/runtime/abort";
export const TESS_RUNTIME_RESET_PATH = "/api/tess/runtime/reset";
export const TESS_RUNTIME_TRACES_PATH = "/api/tess/runtime/traces";
export const TESS_RUNTIME_SESSION_MAINTAIN_PATH = "/api/tess/runtime/session/maintain";
export const TESS_RUNTIME_SESSION_RESPOND_PATH = "/api/tess/runtime/session/respond";
export const TESS_RUNTIME_SESSION_EVENTS_PATH = "/api/tess/runtime/session/events";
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

export const TessToolRiskLevel = Schema.Literals(["read", "reversible", "destructive"]);
export type TessToolRiskLevel = typeof TessToolRiskLevel.Type;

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

export const TessRuntimeTracesResponse = Schema.Struct({
  traces: Schema.Array(TessTurnTrace),
});
export type TessRuntimeTracesResponse = typeof TessRuntimeTracesResponse.Type;
