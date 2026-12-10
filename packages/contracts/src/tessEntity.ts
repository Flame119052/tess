import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { IdentityDeviceIdentity, IdentityDeviceOperation } from "./identity.ts";
import { ModelSelection } from "./modelSelection.ts";
import { PeerLink, PeerLinkCreateInput } from "./peerLink.ts";
import { ProviderInstanceConfigMap } from "./providerInstance.ts";
import { SpeechModelUnloadTimeout } from "./speech.ts";
import {
  EnvironmentTtsSynthesizeRequest,
  TessVoiceProfile,
  TtsModelId,
  TtsRate,
  TtsVoiceId,
  WakeWordSensitivity,
} from "./tts.ts";
import { TessWakeModelSettings } from "./voiceModules.ts";
import {
  DEFAULT_TTS_OUTPUT_TIER_ID,
  ModelRegistryEntryId,
  TtsOutputTierId,
} from "./modelRegistry.ts";
import {
  TessCallerDeviceExecutionRequest,
  TessCallerDeviceExecutionResult,
  TessLiveActivityItem,
  TessMemoryKind,
  TessOwnerProfile,
  TessPendingConfirmation,
  TessProactiveSuggestion,
  TessSessionStatus,
  TessTraceMessage,
  TessRuntimeConfig,
  TessConnectorConfig,
} from "./tessRuntime.ts";

export const TESS_ENTITY_STATUS_PATH = "/api/tess/entity/status";
export const TESS_ENTITY_HOSTS_PATH = "/api/tess/entity/hosts";
export const TESS_ENTITY_MOVE_PATH = "/api/tess/entity/move";
export const TESS_ENTITY_PIN_PATH = "/api/tess/entity/pin";
export const TESS_ENTITY_LOG_PATH = "/api/tess/entity/log";
export const TESS_ENTITY_EVENTS_PATH = "/api/tess/entity/events";
export const TESS_ENTITY_TAILSCALE_PATH = "/api/tess/entity/tailscale";
export const TESS_ENTITY_TAILSCALE_CONNECT_PATH = "/api/tess/entity/tailscale/connect";
export const TESS_ENTITY_TAILSCALE_PAIR_PATH = "/api/tess/entity/tailscale/pair";
export const TESS_ENTITY_POLICY_PATH = "/api/tess/entity/policy";
export const TESS_ENTITY_OFFLINE_MERGE_CONFLICT_EXPORT_PATH =
  "/api/tess/entity/offline-merge-conflict-export";
export const TESS_ENTITY_HOST_APPROVE_PATH = "/api/tess/entity/host/approve";
export const TESS_ENTITY_HOST_UNAPPROVE_PATH = "/api/tess/entity/host/unapprove";
export const TESS_ENTITY_MEMBERSHIP_PATH = "/api/tess/entity/membership";
export const TESS_ENTITY_AUTH_STATUS_PATH = "/api/tess/entity/auth/status";
export const TESS_ENTITY_AUTH_REGISTER_PATH = "/api/tess/entity/auth/register";
export const TESS_ENTITY_AUTH_CHALLENGE_PATH = "/api/tess/entity/auth/challenge";
export const TESS_ENTITY_AUTH_VERIFY_PATH = "/api/tess/entity/auth/verify";
export const TESS_ENTITY_ACTIVE_HOST_PROXY_PATH = "/api/tess/entity/active-host-proxy";

export const TESS_ENTITY_PEER_HEARTBEAT_PATH = "/api/tess/entity/peer/heartbeat";
export const TESS_ENTITY_PEER_SNAPSHOT_PATH = "/api/tess/entity/peer/snapshot";
export const TESS_ENTITY_PEER_CHANGES_PATH = "/api/tess/entity/peer/changes";
export const TESS_ENTITY_PEER_CHANGES_SINCE_PATH = "/api/tess/entity/peer/changes-since";
export const TESS_ENTITY_PEER_MERGE_OFFLINE_PATH = "/api/tess/entity/peer/merge-offline";
export const TESS_ENTITY_PEER_LEASE_PATH = "/api/tess/entity/peer/lease";
export const TESS_ENTITY_PEER_PIN_PATH = "/api/tess/entity/peer/pin";
export const TESS_ENTITY_AUDIT_PATH = "/api/tess/entity/audit";
export const TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH = "/api/tess/entity/peer/device-identity";
export const TESS_ENTITY_PEER_ENROLL_DEVICE_PATH = "/api/tess/entity/peer/enroll-device";
export const TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH = "/api/tess/entity/peer/device-execute";
export const TESS_ENTITY_PEER_ACTIVATE_PATH = "/api/tess/entity/peer/activate";
export const TESS_ENTITY_PEER_DEACTIVATE_PATH = "/api/tess/entity/peer/deactivate";
export const TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH =
  "/api/tess/entity/peer/secret-handoff/prepare";
export const TESS_ENTITY_PEER_SECRET_HANDOFF_PATH = "/api/tess/entity/peer/secret-handoff";
export const TESS_ENTITY_PEER_MEMBERSHIP_PATH = "/api/tess/entity/peer/membership";
export const TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH = "/api/tess/entity/peer/complete-pairing";
export const TESS_ENTITY_PEER_MACHINE_SETUP_PATH = "/api/tess/entity/peer/machine-setup";
export const TESS_ENTITY_PEER_MODEL_STREAM_PATH = "/api/tess/entity/peer/model-stream";
export const TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH = "/api/tess/entity/peer/tts-synthesize";

export const TessEntityActiveHostOperation = Schema.Literals([
  "settingsGet",
  "settingsUpdate",
  "settingsReplay",
  "ttsStatus",
  "ttsModels",
  "ttsDownloadModel",
  "ttsSelectModel",
  "ttsCancelModelDownload",
  "ttsRemoveModel",
  "ttsUpdateSettings",
  "ttsUnload",
  "ttsSynthesize",
]);
export type TessEntityActiveHostOperation = typeof TessEntityActiveHostOperation.Type;

/** Narrow server-to-server operations a standby may ask Tess's active host to perform. */
export const TessEntityActiveHostProxyRequest = Schema.Struct({
  operation: TessEntityActiveHostOperation,
  payload: Schema.optionalKey(Schema.Unknown),
});
export type TessEntityActiveHostProxyRequest = typeof TessEntityActiveHostProxyRequest.Type;

export const TessPeerModelToolSpec = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  description: Schema.String.check(Schema.isMaxLength(4_000)),
  parameters: Schema.Record(Schema.String, Schema.Unknown),
});
export type TessPeerModelToolSpec = typeof TessPeerModelToolSpec.Type;

/** Inference-only work handed to an approved peer. Tool execution and Tess state stay on her active host. */
export const TessPeerModelStreamRequest = Schema.Struct({
  systemPrompt: Schema.String.check(Schema.isMaxLength(200_000)),
  messages: Schema.Array(TessTraceMessage).check(Schema.isMaxLength(400)),
  tools: Schema.Array(TessPeerModelToolSpec).check(Schema.isMaxLength(200)),
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  maxTokens: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32_000 })),
  ),
});
export type TessPeerModelStreamRequest = typeof TessPeerModelStreamRequest.Type;

export const TessPeerModelStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text_delta"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("reasoning_delta"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool_call_delta"),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    id: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    argumentsDelta: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("finish"), finishReason: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("error"), detail: Schema.String }),
]);
export type TessPeerModelStreamEvent = typeof TessPeerModelStreamEvent.Type;

export const TessPeerTtsSynthesizeRequest = Schema.Struct({
  request: EnvironmentTtsSynthesizeRequest,
});
export type TessPeerTtsSynthesizeRequest = typeof TessPeerTtsSynthesizeRequest.Type;

export const TessPeerTtsSynthesizeResponse = Schema.Struct({
  audioBase64: Schema.String.check(Schema.isMaxLength(8_000_000)),
});
export type TessPeerTtsSynthesizeResponse = typeof TessPeerTtsSynthesizeResponse.Type;

/** Public half of an ephemeral X25519 receiver key. The private half never leaves the target. */
export const TessEntitySecretHandoffPublicKey = Schema.Struct({
  kty: Schema.Literal("OKP"),
  crv: Schema.Literal("X25519"),
  x: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type TessEntitySecretHandoffPublicKey = typeof TessEntitySecretHandoffPublicKey.Type;

export const TessEntitySecretHandoffPrepareResponse = Schema.Struct({
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  publicKey: TessEntitySecretHandoffPublicKey,
});
export type TessEntitySecretHandoffPrepareResponse =
  typeof TessEntitySecretHandoffPrepareResponse.Type;

export const TessEntitySignedSecretHandoffPrepareResponse = Schema.Struct({
  ...TessEntitySecretHandoffPrepareResponse.fields,
  signature: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});

/** AEAD payload whose plaintext is visible only to the holder of the target's ephemeral private key. */
export const TessEntitySecretHandoffRequest = Schema.Struct({
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  ephemeralPublicKey: TessEntitySecretHandoffPublicKey,
  nonceBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  ciphertextBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(64_000)),
  tagBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  // Why the secrets are crossing; the receiver checks it against its own membership view.
  // Absent from older senders, which the receiver treats as routine failover sync.
  purpose: Schema.optionalKey(Schema.Literals(["move", "failover"])),
});
export type TessEntitySecretHandoffRequest = typeof TessEntitySecretHandoffRequest.Type;

/** Plaintext carried inside the encrypted handoff payload; it is never replicated as entity state. */
export const TessEntityConnectorSecret = Schema.Struct({
  secretName: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  valueBase64: Schema.String.check(Schema.isMaxLength(48_000)),
});
export type TessEntityConnectorSecret = typeof TessEntityConnectorSecret.Type;

export const TessEntityConnectorSecrets = Schema.Array(TessEntityConnectorSecret);
export type TessEntityConnectorSecrets = typeof TessEntityConnectorSecrets.Type;

export const TessEntityHostId = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
export type TessEntityHostId = typeof TessEntityHostId.Type;

export const TessEntityHostKind = Schema.Literals([
  "imac",
  "vps",
  "dell",
  "mac",
  "windows",
  "linux",
  "server",
  "box",
  "other",
]);
export type TessEntityHostKind = typeof TessEntityHostKind.Type;

/** Machine-local faculties Tess may use only while she is active there. */
export const TessEntityCapabilities = Schema.Struct({
  microphone: Schema.Boolean,
  camera: Schema.Boolean,
  screen: Schema.Boolean,
  touchId: Schema.Boolean,
  localModels: Schema.Boolean,
  foregroundComputerControl: Schema.Boolean,
  backgroundWorkspace: Schema.Boolean,
  visibleBrowser: Schema.Boolean,
  headlessBrowser: Schema.Boolean,
  workers: Schema.Boolean,
});
export type TessEntityCapabilities = typeof TessEntityCapabilities.Type;

export const TessEntityResourceUsage = Schema.Struct({
  cpuPercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  memoryPercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  load1: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  load5: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  load15: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  cpuCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  sampledAt: Schema.String,
});
export type TessEntityResourceUsage = typeof TessEntityResourceUsage.Type;

export const TessEntityInstallState = Schema.Literals([
  "unknown",
  "not_installed",
  "install_offered",
  "installed",
  "paired",
  "excluded",
]);
export type TessEntityInstallState = typeof TessEntityInstallState.Type;

export const TessEntityHostPlatform = Schema.Literals([
  "macos",
  "windows",
  "linux",
  "server",
  "box",
  "phone_or_tablet",
  "unknown",
]);
export type TessEntityHostPlatform = typeof TessEntityHostPlatform.Type;

export const TessEntityTailscaleNode = Schema.Struct({
  nodeId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  tailscaleName: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  hostName: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  os: Schema.String.check(Schema.isMaxLength(120)),
  platform: TessEntityHostPlatform,
  addresses: Schema.Array(Schema.String.check(Schema.isMaxLength(160))),
  online: Schema.Boolean,
  isSelf: Schema.Boolean,
  tags: Schema.Array(Schema.String.check(Schema.isMaxLength(160))),
});
export type TessEntityTailscaleNode = typeof TessEntityTailscaleNode.Type;

export const TessEntityMachineSetupStepState = Schema.Literals([
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
  "cancelled",
]);
export type TessEntityMachineSetupStepState = typeof TessEntityMachineSetupStepState.Type;

export const TessEntityMachineSetupStep = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  state: TessEntityMachineSetupStepState,
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  bytesDone: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  bytesTotal: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type TessEntityMachineSetupStep = typeof TessEntityMachineSetupStep.Type;

export const TessEntityMachineSetupState = Schema.Literals([
  "unapproved",
  "setting_up",
  "ready",
  "setup_failed",
]);
export type TessEntityMachineSetupState = typeof TessEntityMachineSetupState.Type;

export const TessEntityModelReadiness = Schema.Struct({
  modelId: ModelRegistryEntryId,
  role: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  installed: Schema.Boolean,
  required: Schema.Boolean,
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityModelReadiness = typeof TessEntityModelReadiness.Type;

export const TessEntityTtsTierReadiness = Schema.Struct({
  tierId: TtsOutputTierId,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  ready: Schema.Boolean,
  activeModelId: Schema.NullOr(ModelRegistryEntryId),
  reasons: Schema.Array(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityTtsTierReadiness = typeof TessEntityTtsTierReadiness.Type;

/** Machine-local readiness reported after the one-time pairing approval. `installPlan` is
 * descriptive evidence for the owner; production execution remains local to the approved machine. */
export const TessEntityMachineSetup = Schema.Struct({
  state: TessEntityMachineSetupState,
  approved: Schema.Boolean,
  installed: Schema.Boolean,
  versionCompatible: Schema.Boolean,
  homeCreated: Schema.Boolean,
  models: Schema.Array(TessEntityModelReadiness),
  ttsTiers: Schema.Array(TessEntityTtsTierReadiness),
  steps: Schema.Array(TessEntityMachineSetupStep),
  installPlan: Schema.Array(Schema.String.check(Schema.isMaxLength(500))),
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  updatedAt: Schema.String,
});
export type TessEntityMachineSetup = typeof TessEntityMachineSetup.Type;

export const TESS_MACHINE_SETUP_PREFLIGHT_PATH = "/api/tess/machine-setup/preflight";
export const TESS_MACHINE_SETUP_EVENTS_PATH = "/api/tess/machine-setup/events";
export const TESS_MACHINE_SETUP_STEP_CONTROL_PATH = "/api/tess/machine-setup/step";
export const TESS_MACHINE_SETUP_STATUS_PATH = "/api/tess/machine-setup/status";

/** Hardware and disk facts plus the registry-derived install size, so onboarding can decide
 * whether the planned setup fits before any download starts. */
export const TessMachineSetupPreflight = Schema.Struct({
  arch: Schema.String,
  appleSilicon: Schema.Boolean,
  totalRamBytes: Schema.Finite,
  freeRamBytes: Schema.Finite,
  freeDiskBytes: Schema.Finite,
  networkReachable: Schema.Boolean,
  requiredBytes: Schema.Finite,
  freeBytes: Schema.Finite,
  marginBytes: Schema.Finite,
  fits: Schema.Boolean,
});
export type TessMachineSetupPreflight = typeof TessMachineSetupPreflight.Type;

export const TessMachineSetupEvent = Schema.Struct({
  type: Schema.Literals(["step", "job-started", "job-completed", "job-failed"]),
  step: Schema.NullOr(TessEntityMachineSetupStep),
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  at: Schema.String,
});
export type TessMachineSetupEvent = typeof TessMachineSetupEvent.Type;

export const TessMachineSetupStepControlRequest = Schema.Struct({
  stepId: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  action: Schema.Literals(["cancel", "retry"]),
});
export type TessMachineSetupStepControlRequest = typeof TessMachineSetupStepControlRequest.Type;

export const tessEntityMachineReady = (setup: TessEntityMachineSetup | undefined) =>
  setup?.state === "ready" &&
  setup.installed &&
  setup.versionCompatible &&
  setup.homeCreated &&
  setup.models.every((model) => !model.required || model.installed);

export const TessEntityHost = Schema.Struct({
  hostId: TessEntityHostId,
  environmentId: Schema.NullOr(EnvironmentId),
  kind: TessEntityHostKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  urls: Schema.Array(Schema.String.check(Schema.isMaxLength(2048))),
  capabilities: TessEntityCapabilities,
  lastSeenAt: Schema.NullOr(Schema.String),
  stateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Generation of the newest replicated state change the host has reported. */
  stateGeneration: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** When the active host last pushed replicated state to this host. */
  lastStateSyncAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reachable: Schema.Boolean,
  tailscaleNodeId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  platform: Schema.optionalKey(TessEntityHostPlatform),
  resources: Schema.optionalKey(Schema.NullOr(TessEntityResourceUsage)),
  installState: Schema.optionalKey(TessEntityInstallState),
  machineSetup: Schema.optionalKey(TessEntityMachineSetup),
  autoMoveOptOut: Schema.optionalKey(Schema.Boolean),
  shutdownGuardOptOut: Schema.optionalKey(Schema.Boolean),
  voter: Schema.optionalKey(Schema.Boolean),
});
export type TessEntityHost = typeof TessEntityHost.Type;

export const TessEntityLease = Schema.Struct({
  hostId: TessEntityHostId,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  fencingToken: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  stateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  acquiredAt: Schema.String,
  expiresAt: Schema.String,
  voters: Schema.Array(TessEntityHostId),
  membershipEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type TessEntityLease = typeof TessEntityLease.Type;

export const TessEntityPin = Schema.Struct({
  hostId: Schema.NullOr(TessEntityHostId),
  reason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: Schema.String,
});
export type TessEntityPin = typeof TessEntityPin.Type;

/** A monotonically epoch-numbered voter set. Leases name their epoch so stale members cannot help an old configuration elect a second owner. */
export const TessEntityMembership = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  voters: Schema.Array(TessEntityHostId),
  updatedAt: Schema.String,
  reason: Schema.String.check(Schema.isMaxLength(500)),
});
export type TessEntityMembership = typeof TessEntityMembership.Type;

export const TessMigrationPhase = Schema.Literals([
  "preparing",
  "snapshotting",
  "catching_up",
  "quiescing",
  "fencing",
  "activating",
  "following",
  "completed",
  "failed",
]);
export type TessMigrationPhase = typeof TessMigrationPhase.Type;

export const TessMigrationRecord = Schema.Struct({
  migrationId: TrimmedNonEmptyString,
  reason: Schema.String.check(Schema.isMaxLength(500)),
  sourceHostId: Schema.NullOr(TessEntityHostId),
  targetHostId: TessEntityHostId,
  phase: TessMigrationPhase,
  generation: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  sourceVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  targetVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  startedAt: Schema.String,
  updatedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(
    Schema.Struct({
      code: Schema.String,
      message: Schema.String,
    }),
  ),
});
export type TessMigrationRecord = typeof TessMigrationRecord.Type;

export const TessEntityConversationSnapshot = Schema.Struct({
  sessionId: Schema.String,
  messages: Schema.Array(TessTraceMessage),
  updatedAt: Schema.String,
});
export type TessEntityConversationSnapshot = typeof TessEntityConversationSnapshot.Type;

/** Long-running work is transferred by reference; the new host re-attaches instead of rerunning it. */
export const TessEntityWorkReference = Schema.Struct({
  workId: TrimmedNonEmptyString,
  kind: Schema.Literals(["voice_turn", "orchestration_thread", "worker", "confirmation"]),
  label: Schema.String,
  sourceHostId: TessEntityHostId,
  disposition: Schema.Literals(["adopted_by_reference", "interrupted_at_step_boundary"]),
  detail: Schema.String,
});
export type TessEntityWorkReference = typeof TessEntityWorkReference.Type;

export const TessEntityKernelMemory = Schema.Struct({
  id: Schema.String,
  kind: TessMemoryKind,
  text: Schema.String,
  scope: Schema.String,
  provenance: Schema.String,
  confidence: Schema.Finite,
  pinned: Schema.Boolean,
  created: Schema.Finite,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  supersededBy: Schema.NullOr(Schema.String),
  embeddingBase64: Schema.NullOr(Schema.String),
});
export type TessEntityKernelMemory = typeof TessEntityKernelMemory.Type;

export const TessEntityKernelProfile = Schema.Struct({
  profile: TessOwnerProfile,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  updatedAt: Schema.Finite,
});
export type TessEntityKernelProfile = typeof TessEntityKernelProfile.Type;

export const TessEntityKernelGenome = Schema.Struct({
  constitution: Schema.String,
  dials: Schema.Struct({
    warmth: Schema.Finite,
    directness: Schema.Finite,
    dryWit: Schema.Finite,
    brevity: Schema.Finite,
    voiceMode: Schema.String,
  }),
  policy: Schema.Struct({
    read: Schema.String,
    local_reversible: Schema.String,
    outward: Schema.String,
    sensitive: Schema.String,
    never_auto: Schema.String,
  }),
  preferences: Schema.Array(
    Schema.Struct({ scope: Schema.String, key: Schema.String, value: Schema.String }),
  ),
});
export type TessEntityKernelGenome = typeof TessEntityKernelGenome.Type;

export const TessEntityKernelObservation = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  preference: Schema.String,
  thread: Schema.String,
  created: Schema.Finite,
  consumed: Schema.Boolean,
});
export type TessEntityKernelObservation = typeof TessEntityKernelObservation.Type;

export const TessEntityKernelProposal = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  preference: Schema.String,
  expires: Schema.Finite,
  status: Schema.Literals(["open", "expired", "ratified", "dismissed"]),
});
export type TessEntityKernelProposal = typeof TessEntityKernelProposal.Type;

/** Logical kernel tables, transferred through the open database instead of copying a live SQLite file. */
export const TessEntityKernelState = Schema.Struct({
  memories: Schema.Array(TessEntityKernelMemory),
  ownerProfile: Schema.NullOr(TessEntityKernelProfile),
  genomeHead: Schema.NullOr(Schema.String),
  genomes: Schema.Array(Schema.Struct({ hash: Schema.String, genome: TessEntityKernelGenome })),
  observations: Schema.Array(TessEntityKernelObservation),
  proposals: Schema.Array(TessEntityKernelProposal),
});
export type TessEntityKernelState = typeof TessEntityKernelState.Type;

/** One consistent kernel-database snapshot. Tables are intentionally not enumerated here: new mind
 * tables move automatically, while the schema fingerprint refuses unlike kernel versions. */
export const TessEntityKernelDatabaseSnapshot = Schema.Struct({
  schemaVersion: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  bytesBase64: Schema.String,
});
export type TessEntityKernelDatabaseSnapshot = typeof TessEntityKernelDatabaseSnapshot.Type;

/** A file beneath Tess's durable state directory, encoded for snapshot/log shipping. */
// Total byte cap for the home files a migration snapshot can carry. Capture enforces it,
// and the offline merge validates the union against it before mutating anything.
export const TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES = 24 * 1024 * 1024;

export const TessEntityArtifact = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  sha256: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  bytesBase64: Schema.String,
  updatedAt: Schema.String,
});
export type TessEntityArtifact = typeof TessEntityArtifact.Type;

export const TessEntityProactiveState = Schema.Struct({
  suggestions: Schema.Array(TessProactiveSuggestion),
  lastCreatedMs: Schema.NullOr(Schema.Finite),
  nextId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type TessEntityProactiveState = typeof TessEntityProactiveState.Type;

export const TessEntityLiveState = Schema.Struct({
  enabled: Schema.Boolean,
  focusedThreadId: Schema.NullOr(Schema.String),
  focusedProjectId: Schema.NullOr(Schema.String),
  threads: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      title: Schema.String,
      projectId: Schema.String,
    }),
  ),
  projects: Schema.Array(
    Schema.Struct({
      projectId: Schema.String,
      title: Schema.String,
    }),
  ),
  running: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      threadId: Schema.String,
      label: Schema.String,
    }),
  ),
  items: Schema.Array(TessLiveActivityItem),
});
export type TessEntityLiveState = typeof TessEntityLiveState.Type;

export const TessEntityMigrationPolicy = Schema.Struct({
  /**
   * Preferred always-on standby. Null keeps failover open to every approved voter; for
   * connector-secret sync the single other approved voter is then the implicit failover
   * host, and with two or more no secrets sync until a failover machine is picked.
   */
  failoverHostId: Schema.NullOr(TessEntityHostId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  autoMoveEnabled: Schema.Boolean,
  shutdownGuardEnabled: Schema.Boolean,
  highCpuPercent: Schema.Finite,
  highMemoryPercent: Schema.Finite,
  highLoadPerCore: Schema.Finite,
  releaseCpuPercent: Schema.Finite,
  releaseMemoryPercent: Schema.Finite,
  cooldownMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  overloadedSamplesRequired: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: Schema.String,
  lastAutomaticMoveAt: Schema.NullOr(Schema.String),
  overloadedSince: Schema.NullOr(Schema.String),
});
export type TessEntityMigrationPolicy = typeof TessEntityMigrationPolicy.Type;

export const defaultTessEntityMigrationPolicy: TessEntityMigrationPolicy = {
  failoverHostId: null,
  autoMoveEnabled: true,
  shutdownGuardEnabled: true,
  highCpuPercent: 85,
  highMemoryPercent: 90,
  highLoadPerCore: 2,
  releaseCpuPercent: 70,
  releaseMemoryPercent: 80,
  cooldownMs: 10 * 60_000,
  overloadedSamplesRequired: 3,
  revision: 0,
  updatedAt: "1970-01-01T00:00:00.000Z",
  lastAutomaticMoveAt: null,
  overloadedSince: null,
};

/** A reply interrupted by a forced move is durable input plus the partial answer already spoken. */
export const TessEntityPartialReply = Schema.Struct({
  replyId: TrimmedNonEmptyString,
  sessionId: Schema.String,
  turnId: Schema.String,
  input: Schema.String,
  partialText: Schema.String,
  interruptedAt: Schema.String,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  replayRequested: Schema.Boolean,
});
export type TessEntityPartialReply = typeof TessEntityPartialReply.Type;

/** Privacy erasure is itself replicated so a standby cannot resurrect deleted state after failover. */
export const TessEntityErasureTombstone = Schema.Struct({
  tombstoneId: TrimmedNonEmptyString,
  subjectKind: Schema.Literals(["session", "memory", "trace", "artifact"]),
  subjectId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  erasedAt: Schema.String,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type TessEntityErasureTombstone = typeof TessEntityErasureTombstone.Type;

export const TESS_ENTITY_PERSONALITY_ARTIFACTS = [
  "mind.json",
  "dream-journal.jsonl",
  "rsi-ledger.jsonl",
] as const;

/** Reserved portable snapshot prefix for voice profiles, call templates, and learned voice
 * preferences. Scene moments, zones, sources, and learning clips are room/machine state and are
 * deliberately not captured under this prefix. */
export const TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX = "voice-stores/";

/** The highest settings write applied from each origin follows the settings during a handoff. */
export const TessSettingsReplayReceipts = Schema.Record(
  EnvironmentId,
  Schema.Int.check(Schema.isGreaterThan(0)),
);
export type TessSettingsReplayReceipts = typeof TessSettingsReplayReceipts.Type;

/** Server-owned settings that are part of Tess herself rather than the machine she is using. */
export const TessEntityPortableSettings = Schema.Struct({
  replayReceipts: Schema.optionalKey(TessSettingsReplayReceipts),
  tessRuntime: TessRuntimeConfig,
  tessConnectors: Schema.optionalKey(Schema.Array(TessConnectorConfig)),
  tessOwnerSettingsMigrationRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tessUserName: Schema.String.check(Schema.isMaxLength(120)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  tessVoiceHudEnabled: Schema.Boolean,
  tessWakeWordEnabled: Schema.Boolean,
  tessWakeWordSensitivity: WakeWordSensitivity,
  tessAutoSpeakResponses: Schema.Boolean,
  tessFastRuntimeEnabled: Schema.Boolean,
  tessVoiceProfile: Schema.NullOr(TessVoiceProfile),
  tessModelSelection: Schema.NullOr(ModelSelection),
  tessWakeModel: TessWakeModelSettings,
  ttsModelId: TtsModelId,
  ttsOutputTier: TtsOutputTierId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TTS_OUTPUT_TIER_ID)),
  ),
  ttsVoiceId: TtsVoiceId,
  ttsRate: TtsRate,
  ttsDirectionEnabled: Schema.optionalKey(Schema.Boolean),
  ttsModelUnloadTimeout: SpeechModelUnloadTimeout,
  /**
   * Provider instances that may follow the host. Refresh tokens, cookies and
   * keychain entries are already removed. Absent on older snapshots.
   */
  providerInstances: Schema.optionalKey(ProviderInstanceConfigMap),
  /** Instance ids whose credentials stay on the host, so this machine signs in itself. */
  providerSignInOnThisMachine: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The sentence shown beside those instances. */
  providerSignInLabel: Schema.optionalKey(Schema.String),
});
export type TessEntityPortableSettings = typeof TessEntityPortableSettings.Type;

export const TessEntityPortableState = Schema.Struct({
  settings: Schema.optionalKey(TessEntityPortableSettings),
  conversations: Schema.Array(TessEntityConversationSnapshot),
  sessionStatuses: Schema.Array(TessSessionStatus),
  pendingConfirmations: Schema.Array(TessPendingConfirmation),
  proactive: TessEntityProactiveState,
  live: TessEntityLiveState,
  work: Schema.Array(TessEntityWorkReference),
  kernelDatabase: Schema.optionalKey(TessEntityKernelDatabaseSnapshot),
  artifacts: Schema.Array(TessEntityArtifact),
  partialReplies: Schema.Array(TessEntityPartialReply),
  erasureTombstones: Schema.Array(TessEntityErasureTombstone),
});
export type TessEntityPortableState = typeof TessEntityPortableState.Type;

export const emptyTessEntityPortableState: TessEntityPortableState = {
  conversations: [],
  sessionStatuses: [],
  pendingConfirmations: [],
  proactive: { suggestions: [], lastCreatedMs: null, nextId: 0 },
  live: {
    enabled: true,
    focusedThreadId: null,
    focusedProjectId: null,
    threads: [],
    projects: [],
    running: [],
    items: [],
  },
  work: [],
  artifacts: [],
  partialReplies: [],
  erasureTombstones: [],
};

export const TessEntitySnapshot = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  createdAt: Schema.String,
  sourceHostId: TessEntityHostId,
  state: TessEntityPortableState,
});
export type TessEntitySnapshot = typeof TessEntitySnapshot.Type;

export const TessEntityChange = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  hostId: TessEntityHostId,
  createdAt: Schema.String,
  kind: Schema.Literals(["state", "erasure_tombstone"]),
  tombstone: Schema.optionalKey(Schema.NullOr(TessEntityErasureTombstone)),
  state: TessEntityPortableState,
});
export type TessEntityChange = typeof TessEntityChange.Type;

export const TessEntityClientFollow = Schema.Struct({
  activeHostId: Schema.NullOr(TessEntityHostId),
  urls: Schema.Array(Schema.String),
  generation: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type TessEntityClientFollow = typeof TessEntityClientFollow.Type;

export const TessEntityStatus = Schema.Struct({
  localHostId: TessEntityHostId,
  activeHostId: Schema.NullOr(TessEntityHostId),
  localRole: Schema.Literals(["active", "standby", "inactive"]),
  lease: Schema.NullOr(TessEntityLease),
  pin: TessEntityPin,
  hosts: Schema.Array(TessEntityHost),
  localStateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  migration: Schema.NullOr(TessMigrationRecord),
  follow: TessEntityClientFollow,
  leaseRule: Schema.optionalKey(Schema.Literals(["majority", "preferred", "confirming_preferred"])),
  heartbeatError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  membership: Schema.optionalKey(TessEntityMembership),
  policy: Schema.optionalKey(TessEntityMigrationPolicy),
  // Count of divergent offline settings/kernel copies the merge could not take
  // (committed wins); the discarded copies are kept on the active host.
  offlineMergeConflicts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        at: Schema.String,
        kind: Schema.Literals(["settings", "kernelDatabase"]),
        sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
  ),
  // Set when connector secrets sync nowhere because no failover host is configured and
  // several approved voters make the target ambiguous.
  failoverSecretsWarning: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // Set when a measured peer clock offset exceeds the lease skew margin and solo lease
  // takeover is refused as unsafe.
  clockSkewWarning: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // The last offline merge rejected before mutation, kept after the batch drops so the
  // operator can see why a branch never lands. Null when nothing was rejected.
  offlineMergeRejection: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        at: Schema.String,
        reason: Schema.String,
        sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
  ),
});
export type TessEntityStatus = typeof TessEntityStatus.Type;

export const TessEntityMoveRequest = Schema.Struct({
  targetHostId: Schema.optionalKey(TessEntityHostId),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityMoveRequest = typeof TessEntityMoveRequest.Type;

export const TessEntityMoveResponse = Schema.Struct({
  migration: TessMigrationRecord,
  status: TessEntityStatus,
});
export type TessEntityMoveResponse = typeof TessEntityMoveResponse.Type;

export const TessEntityPinRequest = Schema.Struct({
  hostId: Schema.NullOr(TessEntityHostId),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityPinRequest = typeof TessEntityPinRequest.Type;

export const TessEntityPinResponse = Schema.Struct({
  pin: TessEntityPin,
  status: TessEntityStatus,
});
export type TessEntityPinResponse = typeof TessEntityPinResponse.Type;

export const TessEntityHostsResponse = Schema.Struct({
  hosts: Schema.Array(TessEntityHost),
});
export type TessEntityHostsResponse = typeof TessEntityHostsResponse.Type;

export const TessEntityLogResponse = Schema.Struct({
  migrations: Schema.Array(TessMigrationRecord),
  changes: Schema.Array(
    Schema.Struct({
      sequence: Schema.Int,
      generation: Schema.Int,
      hostId: TessEntityHostId,
      createdAt: Schema.String,
      kind: Schema.String,
    }),
  ),
});
export type TessEntityLogResponse = typeof TessEntityLogResponse.Type;

export const TessEntityEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status_changed"), status: TessEntityStatus }),
  Schema.Struct({ type: Schema.Literal("migration"), migration: TessMigrationRecord }),
  Schema.Struct({
    type: Schema.Literal("replication"),
    hostId: TessEntityHostId,
    sequence: Schema.Int,
  }),
  Schema.Struct({ type: Schema.Literal("follow"), follow: TessEntityClientFollow }),
]);
export type TessEntityEvent = typeof TessEntityEvent.Type;

export const TessEntityErrorCode = Schema.Literals([
  "not_active",
  "active_elsewhere",
  "host_unknown",
  "host_unreachable",
  "host_not_ready",
  "capability_missing",
  "pinned",
  "lease_unavailable",
  "quorum_unavailable",
  "stale_generation",
  "replication_lagged",
  "migration_in_progress",
  "migration_not_found",
  "transport_failed",
  "invalid_state",
  "unauthorized",
]);
export type TessEntityErrorCode = typeof TessEntityErrorCode.Type;

export const TessEntityErrorBody = Schema.Struct({
  code: TessEntityErrorCode,
  message: Schema.String,
});
export type TessEntityErrorBody = typeof TessEntityErrorBody.Type;

export const TessEntityHostApprovalRequest = Schema.Struct({
  hostId: TessEntityHostId,
});
export type TessEntityHostApprovalRequest = typeof TessEntityHostApprovalRequest.Type;

export const TessEntityPeerMachineSetupRequest = Schema.Struct({
  targetVersion: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  approved: Schema.Boolean,
});

export const TessEntityHostApprovalResponse = Schema.Struct({
  host: TessEntityHost,
});
export type TessEntityHostApprovalResponse = typeof TessEntityHostApprovalResponse.Type;
export type TessEntityPeerMachineSetupRequest = typeof TessEntityPeerMachineSetupRequest.Type;

export const TessEntityPeerMachineSetupResponse = Schema.Struct({
  setup: TessEntityMachineSetup,
});
export type TessEntityPeerMachineSetupResponse = typeof TessEntityPeerMachineSetupResponse.Type;

export const TessEntityTailscaleStatusResponse = Schema.Struct({
  available: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  nodes: Schema.Array(TessEntityTailscaleNode),
  hosts: Schema.Array(TessEntityHost),
});
export type TessEntityTailscaleStatusResponse = typeof TessEntityTailscaleStatusResponse.Type;

export const TessEntityTailscalePairRequest = Schema.Struct({
  nodeId: TrimmedNonEmptyString,
  consent: Schema.Literal(true),
  /**
   * A pairing code minted on the target machine (`t3 pair` there, or its Connections
   * settings). Required the first time this node is linked so pairing is confirmed on
   * both machines, not just claimed here. Already-linked nodes skip it.
   */
  pairingCode: Schema.optionalKey(TrimmedNonEmptyString),
});
export type TessEntityTailscalePairRequest = typeof TessEntityTailscalePairRequest.Type;

export const TessEntityTailscalePairResponse = Schema.Struct({
  host: Schema.NullOr(Schema.Unknown),
  membership: Schema.NullOr(Schema.Unknown),
  /** The peer link created (or already held) during pairing. */
  link: Schema.NullOr(PeerLink),
  /** The reverse link the peer created back to this machine in the same ceremony. */
  reverseLink: Schema.optionalKey(Schema.NullOr(PeerLink)),
  /** Both machines registered each other's device signing key. */
  deviceKeysExchanged: Schema.Boolean,
  /** The peer enrolled this machine's device key on its side. */
  peerEnrolled: Schema.Boolean,
});
export type TessEntityTailscalePairResponse = typeof TessEntityTailscalePairResponse.Type;

/** One durable pairing/enrollment event, appended on both machines. */
export const TessEntityAuditEntry = Schema.Struct({
  at: Schema.String,
  event: Schema.String.check(Schema.isMaxLength(80)),
  hostId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
  environmentId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
  detail: Schema.String.check(Schema.isMaxLength(500)),
});
export type TessEntityAuditEntry = typeof TessEntityAuditEntry.Type;

export const TessEntityAuditResponse = Schema.Struct({
  entries: Schema.Array(TessEntityAuditEntry),
});
export type TessEntityAuditResponse = typeof TessEntityAuditResponse.Type;

export const TessEntityPeerCompletePairingRequest = Schema.Struct({
  ...PeerLinkCreateInput.fields,
  /** The host asking the peer to link back, so the peer can show it in its ownership group now. */
  host: Schema.optionalKey(TessEntityHost),
});
export type TessEntityPeerCompletePairingRequest = typeof TessEntityPeerCompletePairingRequest.Type;

// This endpoint is plain JSON rather than the typed RPC channel, so its date fields use the
// string wire encoding while decoding to the same DateTime types as PeerLink.
const PeerLinkPlainJson = Schema.Struct({
  ...PeerLink.fields,
  linkedAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  lastReachedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export const TessEntityPeerCompletePairingResponse = Schema.Struct({
  link: PeerLinkPlainJson,
  deviceKeyEnrolled: Schema.optionalKey(Schema.Boolean),
});
export type TessEntityPeerCompletePairingResponse =
  typeof TessEntityPeerCompletePairingResponse.Type;

/** What a peer reports about the device key it signs attestations with. */
export const TessEntityPeerDeviceIdentityResponse = Schema.Struct({
  environmentId: Schema.String.check(Schema.isMaxLength(160)),
  label: Schema.String,
  device: IdentityDeviceIdentity,
  operations: Schema.Array(IdentityDeviceOperation),
});
export type TessEntityPeerDeviceIdentityResponse = typeof TessEntityPeerDeviceIdentityResponse.Type;

/** A linked machine registering its device signing key here during pairing. */
export const TessEntityPeerEnrollDeviceRequest = Schema.Struct({
  environmentId: Schema.String.check(Schema.isMaxLength(160)),
  label: Schema.String.check(Schema.isMaxLength(160)),
  device: IdentityDeviceIdentity,
  operations: Schema.Array(IdentityDeviceOperation),
});
export type TessEntityPeerEnrollDeviceRequest = typeof TessEntityPeerEnrollDeviceRequest.Type;

export const TessEntityPeerDeviceExecuteRequest = TessCallerDeviceExecutionRequest;
export type TessEntityPeerDeviceExecuteRequest = TessCallerDeviceExecutionRequest;
export const TessEntityPeerDeviceExecuteResult = TessCallerDeviceExecutionResult;
export type TessEntityPeerDeviceExecuteResult = TessCallerDeviceExecutionResult;

export const TessEntityPolicyRequest = Schema.Struct({
  failoverHostId: Schema.optionalKey(Schema.NullOr(TessEntityHostId)),
  autoMoveEnabled: Schema.optionalKey(Schema.Boolean),
  shutdownGuardEnabled: Schema.optionalKey(Schema.Boolean),
});
export type TessEntityPolicyRequest = typeof TessEntityPolicyRequest.Type;

export const TessEntityPolicyResponse = Schema.Struct({
  policy: TessEntityMigrationPolicy,
  status: TessEntityStatus,
});
export type TessEntityPolicyResponse = typeof TessEntityPolicyResponse.Type;

export const TessEntityMembershipRequest = Schema.Struct({
  voters: Schema.Array(TessEntityHostId),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityMembershipRequest = typeof TessEntityMembershipRequest.Type;

export const TessEntityMembershipResponse = Schema.Struct({
  membership: TessEntityMembership,
  status: TessEntityStatus,
});
export type TessEntityMembershipResponse = typeof TessEntityMembershipResponse.Type;

export const TessEntityWriteMembershipRequest = Schema.Struct({
  membership: TessEntityMembership,
});
export type TessEntityWriteMembershipRequest = typeof TessEntityWriteMembershipRequest.Type;

export const TessEntityWriteMembershipResponse = Schema.Struct({
  accepted: Schema.Boolean,
  highestEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.NullOr(Schema.String),
});
export type TessEntityWriteMembershipResponse = typeof TessEntityWriteMembershipResponse.Type;

export const TessEntityFallbackAuthMethod = Schema.Literals([
  "passkey",
  "password",
  "password_totp",
]);
export type TessEntityFallbackAuthMethod = typeof TessEntityFallbackAuthMethod.Type;

export const TessEntityAuthStatus = Schema.Struct({
  passkeyRegistered: Schema.Boolean,
  passwordConfigured: Schema.Boolean,
  totpEnabled: Schema.Boolean,
  rateLimitedUntil: Schema.NullOr(Schema.String),
  lockedUntil: Schema.NullOr(Schema.String),
});
export type TessEntityAuthStatus = typeof TessEntityAuthStatus.Type;

export const TessEntityPasskeyAttestation = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  clientDataJSON: TrimmedNonEmptyString,
  attestationObject: TrimmedNonEmptyString,
});
export type TessEntityPasskeyAttestation = typeof TessEntityPasskeyAttestation.Type;

export const TessEntityPasskeyAssertion = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  clientDataJSON: TrimmedNonEmptyString,
  authenticatorData: TrimmedNonEmptyString,
  signature: TrimmedNonEmptyString,
});
export type TessEntityPasskeyAssertion = typeof TessEntityPasskeyAssertion.Type;

export const TessEntityAuthRegisterRequest = Schema.Struct({
  challengeId: TrimmedNonEmptyString,
  method: TessEntityFallbackAuthMethod,
  relyingPartyId: Schema.optionalKey(TrimmedNonEmptyString),
  password: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  totpSecret: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  passkeyAttestation: Schema.optionalKey(TessEntityPasskeyAttestation),
});
export type TessEntityAuthRegisterRequest = typeof TessEntityAuthRegisterRequest.Type;

export const TessEntityAuthChallengeRequest = Schema.Struct({
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  method: Schema.optionalKey(TessEntityFallbackAuthMethod),
});
export type TessEntityAuthChallengeRequest = typeof TessEntityAuthChallengeRequest.Type;

export const TessEntityAuthChallenge = Schema.Struct({
  challengeId: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  actionFingerprint: TrimmedNonEmptyString,
  nonce: TrimmedNonEmptyString,
  expiresAt: Schema.String,
  methods: Schema.Array(TessEntityFallbackAuthMethod),
  relyingPartyId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type TessEntityAuthChallenge = typeof TessEntityAuthChallenge.Type;

export const TessEntityAuthVerifyRequest = Schema.Struct({
  challengeId: TrimmedNonEmptyString,
  method: TessEntityFallbackAuthMethod,
  relyingPartyId: Schema.optionalKey(TrimmedNonEmptyString),
  password: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  totpCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
  passkeyAssertion: Schema.optionalKey(TessEntityPasskeyAssertion),
});
export type TessEntityAuthVerifyRequest = typeof TessEntityAuthVerifyRequest.Type;

export const TessEntityAuthVerifyResponse = Schema.Struct({
  approved: Schema.Boolean,
  method: Schema.NullOr(TessEntityFallbackAuthMethod),
  action: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  refusal: Schema.NullOr(Schema.String),
});
export type TessEntityAuthVerifyResponse = typeof TessEntityAuthVerifyResponse.Type;

export const TessEntityHeartbeat = Schema.Struct({
  // Sender clock reading at send time. Peers use it for round-trip clock-offset estimates:
  // entity safety assumes clocks across machines differ by less than the lease skew margin.
  sentAtMs: Schema.optionalKey(Schema.Int),
  host: TessEntityHost,
  lease: Schema.NullOr(TessEntityLease),
  pin: TessEntityPin,
  migration: Schema.NullOr(TessMigrationRecord),
  membership: Schema.optionalKey(TessEntityMembership),
  policy: Schema.optionalKey(TessEntityMigrationPolicy),
});
export type TessEntityHeartbeat = typeof TessEntityHeartbeat.Type;

export const TessEntityWriteLeaseRequest = Schema.Struct({
  lease: TessEntityLease,
});
export type TessEntityWriteLeaseRequest = typeof TessEntityWriteLeaseRequest.Type;

export const TessEntityWriteLeaseResponse = Schema.Struct({
  accepted: Schema.Boolean,
  highestGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.NullOr(Schema.String),
});
export type TessEntityWriteLeaseResponse = typeof TessEntityWriteLeaseResponse.Type;

export const TessEntityWritePinRequest = Schema.Struct({
  pin: TessEntityPin,
});
export type TessEntityWritePinRequest = typeof TessEntityWritePinRequest.Type;

export const TessEntityWritePinResponse = Schema.Struct({
  accepted: Schema.Boolean,
  highestRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.NullOr(Schema.String),
});
export type TessEntityWritePinResponse = typeof TessEntityWritePinResponse.Type;

export const TessEntityInstallSnapshotRequest = Schema.Struct({
  snapshot: TessEntitySnapshot,
});
export type TessEntityInstallSnapshotRequest = typeof TessEntityInstallSnapshotRequest.Type;

export const TessEntityAppendChangesRequest = Schema.Struct({
  changes: Schema.Array(TessEntityChange),
});
export type TessEntityAppendChangesRequest = typeof TessEntityAppendChangesRequest.Type;

export const TessEntityChangesSinceRequest = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type TessEntityChangesSinceRequest = typeof TessEntityChangesSinceRequest.Type;

export const TessEntityChangesSinceResponse = Schema.Struct({
  snapshot: TessEntitySnapshot,
  changes: Schema.Array(TessEntityChange),
});
export type TessEntityChangesSinceResponse = typeof TessEntityChangesSinceResponse.Type;

/** Divergent state quarantined when a newer lease wins. It is retried until the active host merges it. */
export const TessEntityOfflineMergeBatch = Schema.Struct({
  batchId: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  sourceHostId: TessEntityHostId,
  createdAt: Schema.String,
  changes: Schema.Array(TessEntityChange).check(Schema.isMinLength(1)),
});
export type TessEntityOfflineMergeBatch = typeof TessEntityOfflineMergeBatch.Type;

export const TessEntityMergeOfflineRequest = Schema.Struct({
  batch: TessEntityOfflineMergeBatch,
});
export type TessEntityMergeOfflineRequest = typeof TessEntityMergeOfflineRequest.Type;

export const TessEntityMergeOfflineResponse = Schema.Struct({
  accepted: Schema.Boolean,
  mergedSequence: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  reason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});
export type TessEntityMergeOfflineResponse = typeof TessEntityMergeOfflineResponse.Type;

export const TessEntityActivateRequest = Schema.Struct({
  lease: TessEntityLease,
  expectedStateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  migrationId: TrimmedNonEmptyString,
  migration: Schema.optionalKey(TessMigrationRecord),
});
export type TessEntityActivateRequest = typeof TessEntityActivateRequest.Type;

export const TessEntityDeactivateRequest = Schema.Struct({
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type TessEntityDeactivateRequest = typeof TessEntityDeactivateRequest.Type;

export const TessEntityAck = Schema.Struct({ ok: Schema.Boolean });
export type TessEntityAck = typeof TessEntityAck.Type;
