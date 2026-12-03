import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  TessLiveActivityItem,
  TessMemoryKind,
  TessOwnerProfile,
  TessPendingConfirmation,
  TessProactiveSuggestion,
  TessSessionStatus,
  TessTraceMessage,
} from "./tessRuntime.ts";

export const TESS_ENTITY_STATUS_PATH = "/api/tess/entity/status";
export const TESS_ENTITY_HOSTS_PATH = "/api/tess/entity/hosts";
export const TESS_ENTITY_MOVE_PATH = "/api/tess/entity/move";
export const TESS_ENTITY_PIN_PATH = "/api/tess/entity/pin";
export const TESS_ENTITY_LOG_PATH = "/api/tess/entity/log";
export const TESS_ENTITY_EVENTS_PATH = "/api/tess/entity/events";

export const TESS_ENTITY_PEER_HEARTBEAT_PATH = "/api/tess/entity/peer/heartbeat";
export const TESS_ENTITY_PEER_SNAPSHOT_PATH = "/api/tess/entity/peer/snapshot";
export const TESS_ENTITY_PEER_CHANGES_PATH = "/api/tess/entity/peer/changes";
export const TESS_ENTITY_PEER_CHANGES_SINCE_PATH = "/api/tess/entity/peer/changes-since";
export const TESS_ENTITY_PEER_LEASE_PATH = "/api/tess/entity/peer/lease";
export const TESS_ENTITY_PEER_PIN_PATH = "/api/tess/entity/peer/pin";
export const TESS_ENTITY_PEER_ACTIVATE_PATH = "/api/tess/entity/peer/activate";
export const TESS_ENTITY_PEER_DEACTIVATE_PATH = "/api/tess/entity/peer/deactivate";

export const TessEntityHostId = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
export type TessEntityHostId = typeof TessEntityHostId.Type;

export const TessEntityHostKind = Schema.Literals(["imac", "vps", "dell", "other"]);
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

export const TessEntityHost = Schema.Struct({
  hostId: TessEntityHostId,
  environmentId: Schema.NullOr(EnvironmentId),
  kind: TessEntityHostKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  urls: Schema.Array(Schema.String.check(Schema.isMaxLength(2048))),
  capabilities: TessEntityCapabilities,
  lastSeenAt: Schema.NullOr(Schema.String),
  stateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reachable: Schema.Boolean,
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
});
export type TessEntityLease = typeof TessEntityLease.Type;

export const TessEntityPin = Schema.Struct({
  hostId: Schema.NullOr(TessEntityHostId),
  reason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: Schema.String,
});
export type TessEntityPin = typeof TessEntityPin.Type;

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

/** A file beneath Tess's durable state directory, encoded for snapshot/log shipping. */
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

export const TessEntityPortableState = Schema.Struct({
  conversations: Schema.Array(TessEntityConversationSnapshot),
  sessionStatuses: Schema.Array(TessSessionStatus),
  pendingConfirmations: Schema.Array(TessPendingConfirmation),
  proactive: TessEntityProactiveState,
  live: TessEntityLiveState,
  work: Schema.Array(TessEntityWorkReference),
  kernel: TessEntityKernelState,
  artifacts: Schema.Array(TessEntityArtifact),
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
  kernel: {
    memories: [],
    ownerProfile: null,
    genomeHead: null,
    genomes: [],
    observations: [],
    proposals: [],
  },
  artifacts: [],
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
  kind: Schema.Literals(["state"]),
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
});
export type TessEntityStatus = typeof TessEntityStatus.Type;

export const TessEntityMoveRequest = Schema.Struct({
  targetHostId: TessEntityHostId,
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

export const TessEntityHeartbeat = Schema.Struct({
  host: TessEntityHost,
  lease: Schema.NullOr(TessEntityLease),
  pin: TessEntityPin,
  migration: Schema.NullOr(TessMigrationRecord),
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

export const TessEntityActivateRequest = Schema.Struct({
  lease: TessEntityLease,
  expectedStateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  migrationId: TrimmedNonEmptyString,
});
export type TessEntityActivateRequest = typeof TessEntityActivateRequest.Type;

export const TessEntityDeactivateRequest = Schema.Struct({
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type TessEntityDeactivateRequest = typeof TessEntityDeactivateRequest.Type;

export const TessEntityAck = Schema.Struct({ ok: Schema.Boolean });
export type TessEntityAck = typeof TessEntityAck.Type;
