// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/effect-fn-opportunity -- the migration state machine closes over one scoped store/transport pair.
import {
  TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES,
  TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX,
  emptyTessEntityPortableState,
  tessEntityMachineReady,
  type TessEntityActivateRequest,
  type TessEntityChange,
  type TessEntityClientFollow,
  type TessEntityConnectorSecret,
  TessEntityConnectorSecrets,
  type TessEntityDeactivateRequest,
  TessEntityErrorCode,
  type TessEntityEvent,
  type TessEntityHeartbeat,
  type TessEntityHost,
  type TessEntityMembership,
  type TessEntityMembershipRequest,
  type TessEntityMembershipResponse,
  type TessEntityPolicyRequest,
  type TessEntityPolicyResponse,
  type TessEntityLease,
  type TessEntityMoveRequest,
  type TessEntityMoveResponse,
  type TessEntityOfflineMergeBatch,
  type TessEntityMergeOfflineResponse,
  type TessEntityPin,
  type TessEntityPinRequest,
  type TessEntityPinResponse,
  TessEntityPortableState,
  type TessEntitySecretHandoffPrepareResponse,
  type TessEntitySecretHandoffPublicKey,
  type TessEntitySecretHandoffRequest,
  type TessEntitySnapshot,
  type TessEntityStatus,
  type TessEntityWriteLeaseResponse,
  type TessEntityWriteMembershipResponse,
  type TessEntityWritePinResponse,
  type TessMigrationPhase,
  type TessMigrationRecord,
} from "@t3tools/contracts";
import { isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { registerRunningTessEntityState } from "../entityStateFile.ts";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergeTessEntityPortableStates } from "@t3tools/shared/tessEntityMerge";
import * as NodeCrypto from "node:crypto";

import {
  appendChange,
  hostById,
  initialTessEntityStoredState,
  latestMigration,
  majorityOf,
  TessEntityStore,
  upsertHost,
  upsertMigration,
  type TessEntityStoredState,
} from "./TessEntityStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import { TessEntityTransport, TessEntityTransportError } from "./TessEntityTransport.ts";

/** One slow tailnet hop must not mark a machine down. Three misses in a row does. */
const HEARTBEAT_MISSES_BEFORE_UNREACHABLE = 3;
const isTransportError = Schema.is(TessEntityTransportError);

const hostUsesTailnet = (host: TessEntityHost) =>
  host.urls.some((url) => {
    const parsed = URL.parse(url);
    return parsed !== null && isTailnetHost(parsed.hostname);
  });

const heartbeatBudget = (host: TessEntityHost, leaseDurationMs: number) => {
  const leaseSlice = Duration.millis(Math.max(1, Math.floor(leaseDurationMs / 8)));
  if (!hostUsesTailnet(host)) return leaseSlice;
  const tailnet = host.urls.find((url) => {
    const parsed = URL.parse(url);
    return parsed !== null && isTailnetHost(parsed.hostname);
  });
  const probe = tailnet === undefined ? leaseSlice : PeerLinks.probeTimeout(tailnet);
  return Duration.toMillis(probe) > Duration.toMillis(leaseSlice) ? probe : leaseSlice;
};

// Heartbeats omit the recipient's discovery ID and the time it last copied state to this peer.
const withKnownHostMetadata = (hosts: ReadonlyArray<TessEntityHost>, host: TessEntityHost) => {
  const known = hostById(hosts, host.hostId);
  const lastStateSyncAt = host.lastStateSyncAt ?? known?.lastStateSyncAt;
  const tailscaleNodeId = host.tailscaleNodeId ?? known?.tailscaleNodeId;
  return {
    ...host,
    ...(lastStateSyncAt ? { lastStateSyncAt } : {}),
    ...(tailscaleNodeId ? { tailscaleNodeId } : {}),
  };
};

export class TessEntityError extends Schema.TaggedError<
  TessEntityError,
  { readonly brand: unique symbol }
>()("TessEntityError", {
  code: TessEntityErrorCode,
  detail: Schema.String,
  hostId: Schema.optionalKey(Schema.String),
  migrationId: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class TessEntityStateProviderError extends Schema.TaggedError<
  TessEntityStateProviderError,
  { readonly brand: unique symbol }
>()("TessEntityStateProviderError", {
  operation: Schema.Literals(["capture", "restore", "quiesce", "activate", "deactivate"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `Tess entity state ${this.operation} failed: ${this.detail}`;
  }
}

// Plain-data serialization for conflict copies and comparisons. Kept out of Effect
// generators: the inputs are schema-decoded portable values, which are always serializable.
const conflictJsonString = (value: unknown): string => JSON.stringify(value) ?? "";

const isTessEntityError = Schema.is(TessEntityError);
const isStateProviderError = Schema.is(TessEntityStateProviderError);

/**
 * The runtime bridge behind this interface owns Tess's domain state. The migration core owns
 * ownership, ordering, and fencing; it never has to understand memory, voice, or tool internals.
 */
export class TessEntityStateProvider extends Context.Service<
  TessEntityStateProvider,
  {
    readonly capture: Effect.Effect<TessEntityPortableState, TessEntityStateProviderError>;
    /** Cheap: equal values mean a capture would replicate nothing new. */
    readonly changeSignature: Effect.Effect<string, TessEntityStateProviderError>;
    readonly restore: (
      state: TessEntityPortableState,
    ) => Effect.Effect<void, TessEntityStateProviderError>;
    readonly quiesce: Effect.Effect<void, TessEntityStateProviderError>;
    readonly activate: Effect.Effect<void, TessEntityStateProviderError>;
    readonly deactivate: Effect.Effect<void, TessEntityStateProviderError>;
    /** Literal connector secrets held by this host. Secret references stay references and are not exported. */
    readonly exportConnectorSecrets: Effect.Effect<
      ReadonlyArray<TessEntityConnectorSecret>,
      TessEntityStateProviderError
    >;
    readonly importConnectorSecrets: (
      secrets: ReadonlyArray<TessEntityConnectorSecret>,
    ) => Effect.Effect<void, TessEntityStateProviderError>;
    /** Persists one discarded divergent copy in a local-only folder inside the Tess home. */
    readonly recordOfflineMergeConflict: (input: {
      readonly at: string;
      readonly sourceHostId: string;
      readonly kind: "settings" | "kernelDatabase";
      readonly contentJson: string;
    }) => Effect.Effect<void, TessEntityStateProviderError>;
    readonly listOfflineMergeConflicts: Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly at: string;
        readonly kind: "settings" | "kernelDatabase";
        readonly sizeBytes: number;
      }>,
      TessEntityStateProviderError
    >;
    readonly readOfflineMergeConflict: (
      id: string,
    ) => Effect.Effect<string | null, TessEntityStateProviderError>;
  }
>()("t3/tess/entity/TessEntityService/TessEntityStateProvider") {}

export const layerEmptyStateProvider = Layer.succeed(
  TessEntityStateProvider,
  TessEntityStateProvider.of({
    capture: Effect.succeed(emptyTessEntityPortableState),
    changeSignature: Effect.succeed("empty"),
    restore: () => Effect.void,
    quiesce: Effect.void,
    activate: Effect.void,
    deactivate: Effect.void,
    exportConnectorSecrets: Effect.succeed([]),
    recordOfflineMergeConflict: () => Effect.void,
    listOfflineMergeConflicts: Effect.succeed([]),
    readOfflineMergeConflict: () => Effect.succeed(null),
    importConnectorSecrets: () => Effect.void,
  }),
);

export interface TessEntityServiceConfig {
  readonly stateDir: string;
  readonly localHost: Omit<TessEntityHost, "lastSeenAt" | "stateVersion" | "reachable">;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly leaseSkewMarginMs?: number;
  /** Local CPU/memory/load sampler. Tests inject a deterministic one; production samples the host OS. */
  readonly sampleResources?: () => import("@t3tools/contracts").TessEntityResourceUsage;
  /** True while a user-facing reply is active. Automatic migration must never interrupt it. */
  readonly hasActiveReply?: Effect.Effect<boolean>;
  /**
   * A peer answered and refused the signed heartbeat, usually because it has
   * not learned this machine's device key yet. Best effort repair; the host
   * counts reachable only for a bounded window of these refusals.
   */
  readonly onPeerSignatureRefused?: (host: TessEntityHost) => Effect.Effect<void>;
}

const entityError = (
  code: TessEntityErrorCode,
  detail: string,
  extra?: { readonly hostId?: string; readonly migrationId?: string },
) => new TessEntityError({ code, detail, ...extra });

const encodePortableState = Schema.encodeSync(Schema.fromJsonString(TessEntityPortableState));

/** Live awareness, interruption times and traces churn while Tess is idle; alone they replicate nothing. */
const replicationFingerprint = (state: TessEntityPortableState) =>
  encodePortableState({
    ...state,
    live: emptyTessEntityPortableState.live,
    partialReplies: state.partialReplies.map((reply) => ({ ...reply, interruptedAt: "" })),
    artifacts: state.artifacts.filter((artifact) => artifact.path !== "traces.jsonl"),
  });

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const millis = (value: string) =>
  DateTime.make(value).pipe(
    Option.match({
      onNone: () => 0,
      onSome: DateTime.toEpochMillis,
    }),
  );
const stateVersion = (state: TessEntityStoredState) =>
  state.changes.reduce((latest, change) => Math.max(latest, change.sequence), 0);
const stateGeneration = (state: TessEntityStoredState) =>
  state.changes.reduce((latest, change) => Math.max(latest, change.generation), 0);
const fencedHistory = (state: TessEntityStoredState, sequence: number, generation: number) =>
  state.generationCuts.some((cut) => cut.generation > generation && sequence <= cut.stateVersion);
const acceptsGeneration = (state: TessEntityStoredState, sequence: number, generation: number) =>
  generation >= state.highestGeneration || fencedHistory(state, sequence, generation);
const recordGenerationCut = (
  cuts: TessEntityStoredState["generationCuts"],
  lease: TessEntityLease,
): TessEntityStoredState["generationCuts"] => {
  const index = cuts.findIndex((cut) => cut.generation === lease.generation);
  const cut = { generation: lease.generation, stateVersion: lease.stateVersion };
  if (index === -1) return [...cuts, cut].sort((left, right) => left.generation - right.generation);
  return cuts.map((candidate, position) => (position === index ? cut : candidate));
};

const migrationTerminal = (migration: TessMigrationRecord) =>
  migration.phase === "completed" || migration.phase === "failed";

const secretHandoffInfo = "tess-entity-connector-secret-handoff-v1";
const decodeTessEntityConnectorSecrets = Schema.decodeUnknownSync(TessEntityConnectorSecrets);
const secretHandoffAad = (handoffId: string) =>
  Buffer.from(`tess-entity-connector-secret-handoff:${handoffId}`, "utf8");

const secretHandoffKey = (
  privateKey: NodeCrypto.KeyObject,
  publicKeyJwk: TessEntitySecretHandoffPublicKey,
  handoffId: string,
) =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      NodeCrypto.diffieHellman({
        privateKey,
        publicKey: NodeCrypto.createPublicKey({ key: publicKeyJwk, format: "jwk" }),
      }),
      Buffer.from(handoffId, "utf8"),
      Buffer.from(secretHandoffInfo, "utf8"),
      32,
    ),
  );

const encryptConnectorSecrets = (
  secrets: ReadonlyArray<TessEntityConnectorSecret>,
  targetPublicKey: TessEntitySecretHandoffPublicKey,
  handoffId: string,
): TessEntitySecretHandoffRequest => {
  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const key = secretHandoffKey(ephemeral.privateKey, targetPublicKey, handoffId);
  const nonce = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(secretHandoffAad(handoffId));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(secrets), "utf8"),
    cipher.final(),
  ]);
  const publicKey = ephemeral.publicKey.export({
    format: "jwk",
  }) as TessEntitySecretHandoffPublicKey;
  return {
    handoffId,
    ephemeralPublicKey: publicKey,
    nonceBase64: nonce.toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
    tagBase64: cipher.getAuthTag().toString("base64"),
  };
};

const decryptConnectorSecrets = (
  request: TessEntitySecretHandoffRequest,
  receiverPrivateKey: NodeCrypto.KeyObject,
): ReadonlyArray<TessEntityConnectorSecret> => {
  const key = secretHandoffKey(receiverPrivateKey, request.ephemeralPublicKey, request.handoffId);
  const decipher = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(request.nonceBase64, "base64"),
  );
  decipher.setAAD(secretHandoffAad(request.handoffId));
  decipher.setAuthTag(Buffer.from(request.tagBase64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(request.ciphertextBase64, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return decodeTessEntityConnectorSecrets(JSON.parse(plaintext));
};

const quorumSizeFor = (state: TessEntityStoredState) =>
  majorityOf(Math.max(1, state.membership.voters.length));

const twoVoterPreference = (state: TessEntityStoredState) =>
  state.membership.voters.length === 2 &&
  state.policy.failoverHostId !== null &&
  state.membership.voters.includes(state.policy.failoverHostId)
    ? state.policy.failoverHostId
    : null;

const confirmedPreference = (state: TessEntityStoredState) =>
  state.confirmedFailover?.epoch === state.membership.epoch &&
  state.confirmedFailover.hostId === twoVoterPreference(state)
    ? state.confirmedFailover.hostId
    : null;

const mayHoldLeaseAlone = (state: TessEntityStoredState, hostId: string) =>
  confirmedPreference(state) === hostId;

const hostIsVoter = (host: TessEntityHost) =>
  host.voter !== false &&
  host.installState !== "not_installed" &&
  host.installState !== "install_offered" &&
  host.installState !== "excluded";

const uniqueHosts = (hosts: ReadonlyArray<TessEntityHost>) => {
  const seen = new Set<string>();
  return hosts.filter((host) => {
    if (seen.has(host.hostId)) return false;
    seen.add(host.hostId);
    return true;
  });
};

const withoutLocalCredentials = (state: TessEntityPortableState): TessEntityPortableState => ({
  ...state,
  artifacts: state.artifacts.filter((artifact) => artifact.path !== "entity/fallback-auth.json"),
});

const publicChange = (change: TessEntityChange): TessEntityChange => ({
  ...change,
  state: withoutLocalCredentials(change.state),
});

const snapshotFromChange = (
  change: TessEntityChange,
  sourceHostId: string,
): TessEntitySnapshot => ({
  sequence: change.sequence,
  generation: change.generation,
  createdAt: change.createdAt,
  sourceHostId,
  state: withoutLocalCredentials(change.state),
});

export class TessEntityService extends Context.Service<
  TessEntityService,
  {
    readonly getStatus: Effect.Effect<TessEntityStatus, TessEntityError>;
    readonly listHosts: Effect.Effect<ReadonlyArray<TessEntityHost>, TessEntityError>;
    readonly moveNow: (
      input: TessEntityMoveRequest,
    ) => Effect.Effect<TessEntityMoveResponse, TessEntityError>;
    readonly setPin: (
      input: TessEntityPinRequest,
    ) => Effect.Effect<TessEntityPinResponse, TessEntityError>;
    readonly setPolicy: (
      input: TessEntityPolicyRequest,
    ) => Effect.Effect<TessEntityPolicyResponse, TessEntityError>;
    readonly setMembership: (
      input: TessEntityMembershipRequest,
    ) => Effect.Effect<TessEntityMembershipResponse, TessEntityError>;
    readonly getLog: Effect.Effect<
      {
        readonly migrations: ReadonlyArray<TessMigrationRecord>;
        readonly changes: ReadonlyArray<{
          readonly sequence: number;
          readonly generation: number;
          readonly hostId: string;
          readonly createdAt: string;
          readonly kind: string;
        }>;
      },
      TessEntityError
    >;
    readonly publishLocalState: (input?: {
      readonly waitForReplication?: boolean;
    }) => Effect.Effect<TessEntityChange, TessEntityError | TessEntityStateProviderError>;
    readonly heartbeatNow: Effect.Effect<void, TessEntityError>;
    readonly recoverNow: Effect.Effect<
      TessEntityStatus,
      TessEntityError | TessEntityStateProviderError
    >;
    readonly start: Effect.Effect<void, TessEntityError, Scope.Scope>;
    readonly registerHost: (host: TessEntityHost) => Effect.Effect<void, TessEntityError>;
    readonly peerHeartbeat: (
      heartbeat: TessEntityHeartbeat,
      sender?: string,
    ) => Effect.Effect<
      { readonly receivedAtMs: number; readonly processingMs: number },
      TessEntityError
    >;
    readonly peerInstallSnapshot: (
      snapshot: TessEntitySnapshot,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerAppendChanges: (
      changes: ReadonlyArray<TessEntityChange>,
      sender?: string,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly exportOfflineMergeConflict: (
      id: string,
    ) => Effect.Effect<{ readonly contentJson: string } | null, TessEntityError>;
    readonly peerChangesSince: (
      sequence: number,
    ) => Effect.Effect<
      { readonly snapshot: TessEntitySnapshot; readonly changes: ReadonlyArray<TessEntityChange> },
      TessEntityError
    >;
    readonly peerMergeOfflineChanges: (
      batch: TessEntityOfflineMergeBatch,
    ) => Effect.Effect<
      TessEntityMergeOfflineResponse,
      TessEntityError | TessEntityStateProviderError
    >;
    readonly peerWriteLease: (
      lease: TessEntityLease,
      sender?: string,
    ) => Effect.Effect<TessEntityWriteLeaseResponse, TessEntityError>;
    readonly peerWritePin: (
      pin: TessEntityPin,
    ) => Effect.Effect<TessEntityWritePinResponse, TessEntityError>;
    readonly peerWriteMembership: (
      membership: TessEntityMembership,
    ) => Effect.Effect<TessEntityWriteMembershipResponse, TessEntityError>;
    readonly peerActivate: (
      request: TessEntityActivateRequest,
      sender?: string,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerDeactivate: (
      request: TessEntityDeactivateRequest,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerPrepareSecretHandoff: (
      sender?: string,
    ) => Effect.Effect<TessEntitySecretHandoffPrepareResponse, TessEntityError>;
    readonly peerReceiveSecretHandoff: (
      request: TessEntitySecretHandoffRequest,
      sender?: string,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly events: Stream.Stream<TessEntityEvent>;
  }
>()("t3/tess/entity/TessEntityService") {}

export const make = Effect.fn("TessEntityService.make")(function* (
  config: TessEntityServiceConfig,
) {
  const transport = yield* TessEntityTransport;
  const provider = yield* TessEntityStateProvider;
  const platform = yield* HostProcess.Platform;
  const store = new TessEntityStore(`${config.stateDir}/tess/entity/entity-store.json`, {
    flushDirectory: platform !== "win32",
  });
  const startMs = yield* Clock.currentTimeMillis;
  const fallback = initialTessEntityStoredState({
    localHostId: config.localHost.hostId,
    nowIso: iso(startMs),
  });
  const bootstrapStored = store.read(fallback);
  const needsLocalHost = !bootstrapStored.hosts.some(
    (host) => host.hostId === config.localHost.hostId,
  );
  const needsBootstrapMembership = bootstrapStored.membership.voters.length === 0;
  if (needsLocalHost || needsBootstrapMembership) {
    store.write({
      ...bootstrapStored,
      hosts: needsLocalHost
        ? upsertHost(bootstrapStored.hosts, {
            ...config.localHost,
            lastSeenAt: iso(startMs),
            stateVersion: 0,
            reachable: true,
          })
        : bootstrapStored.hosts,
      membership: needsBootstrapMembership
        ? {
            epoch: bootstrapStored.membership.epoch,
            voters: [config.localHost.hostId],
            updatedAt: iso(startMs),
            reason: "Bootstrap the local machine as the initial voting member.",
          }
        : bootstrapStored.membership,
    });
  }

  const initialStored = store.read(fallback);
  const latestStoredChange = initialStored.changes[initialStored.changes.length - 1];
  if (
    latestStoredChange !== undefined &&
    initialStored.pendingReconciliation?.previousLocalGeneration == null
  ) {
    yield* provider.restore(withoutLocalCredentials(latestStoredChange.state));
  }

  yield* provider.deactivate;
  const pubsub = yield* PubSub.unbounded<TessEntityEvent>();
  const moveLock = yield* Semaphore.make(1);
  const activationLock = yield* Semaphore.make(1);
  const reconciliationLock = yield* Semaphore.make(1);
  const replicationFingerprintRef = yield* Ref.make<string | null>(
    latestStoredChange === undefined ? null : replicationFingerprint(latestStoredChange.state),
  );
  const captureSignatureRef = yield* Ref.make<string | null>(null);
  const fencedLocalGenerationsRef = yield* Ref.make(new Set<number>());
  const activationRepairNeededRef = yield* Ref.make(true);
  const heartbeatErrorRef = yield* Ref.make<string | null>(null);
  const heartbeatMissesRef = yield* Ref.make(new Map<string, number>());
  // Measured peer clock offsets in milliseconds (positive: peer ahead), smoothed per host
  // with an exponential average. Entity safety assumes real clock offsets stay well inside
  // the lease skew margin; a measured violation makes solo takeover unsafe.
  const clockOffsetsRef = yield* Ref.make<
    ReadonlyMap<string, { readonly offsetMs: number; readonly measuredAtMs: number }>
  >(new Map());
  const offlineMergeRejectionRef = yield* Ref.make<{
    readonly at: string;
    readonly reason: string;
    readonly sizeBytes: number;
  } | null>(null);
  // Discarded divergent settings/kernel copies from offline merges, newest last.
  // Bounded: at most 5 records, each serialized content capped at 256 KiB.

  const secretHandoffReceivers = new Map<
    string,
    {
      readonly privateKey: NodeCrypto.KeyObject;
      readonly expiresAtMs: number;
      readonly sender?: string;
    }
  >();

  yield* registerRunningTessEntityState(config.stateDir, () => store.read(fallback));
  const read = Effect.sync(() => store.read(fallback));
  const update = (mutate: (state: TessEntityStoredState) => TessEntityStoredState) =>
    Effect.sync(() => store.update(fallback, mutate));
  const nowIso = Effect.map(Clock.currentTimeMillis, iso);
  const awaitingActivation = (state: TessEntityStoredState) =>
    state.pendingActivation !== null &&
    state.lease?.generation === state.pendingActivation.generation;

  const localHost = (
    state: TessEntityStoredState,
    version = stateVersion(state),
  ): TessEntityHost => {
    const configuredSetup = config.localHost.machineSetup;
    const storedSetup = hostById(state.hosts, config.localHost.hostId)?.machineSetup;
    return {
      ...config.localHost,
      lastSeenAt: null,
      stateVersion: version,
      stateGeneration: stateGeneration(state),
      reachable: true,
      ...(configuredSetup !== undefined
        ? { machineSetup: configuredSetup }
        : storedSetup !== undefined
          ? { machineSetup: storedSetup }
          : {}),
    };
  };

  const followFor = (state: TessEntityStoredState): TessEntityClientFollow => {
    const lease = awaitingActivation(state) ? null : state.lease;
    const activeHost = lease === null ? null : hostById(state.hosts, lease.hostId);
    return {
      activeHostId: lease?.hostId ?? null,
      urls: activeHost?.urls ?? [],
      generation: lease?.generation ?? null,
    };
  };

  // The sync target for connector secrets: the configured failover host, or — when none is
  // configured and exactly one other approved voter exists — that voter, which is the only
  // standby a two-machine setup can fail over to. Returns null when the target is ambiguous.
  const secretSyncFailoverHostId = (state: TessEntityStoredState): string | null => {
    if (state.policy.failoverHostId !== null) return state.policy.failoverHostId;
    const otherApprovedVoters = state.hosts.filter(
      (host) =>
        host.hostId !== config.localHost.hostId &&
        state.membership.voters.includes(host.hostId) &&
        tessEntityMachineReady(host.machineSetup),
    );
    return otherApprovedVoters.length === 1 ? otherApprovedVoters[0]!.hostId : null;
  };

  const statusFrom = (state: TessEntityStoredState, nowMs: number): TessEntityStatus => {
    const leaseLive =
      state.lease !== null &&
      millis(state.lease.expiresAt) > nowMs &&
      state.lease.hostId.length > 0 &&
      !awaitingActivation(state);
    const localRole =
      leaseLive && state.lease?.hostId === config.localHost.hostId
        ? "active"
        : state.changes.length > 0
          ? "standby"
          : "inactive";
    return {
      localHostId: config.localHost.hostId,
      activeHostId: leaseLive ? (state.lease?.hostId ?? null) : null,
      localRole,
      lease: state.lease,
      pin: state.pin,
      hosts: state.hosts,
      localStateVersion: stateVersion(state),
      migration: latestMigration(state.migrations),
      follow: followFor(state),
      leaseRule:
        twoVoterPreference(state) === null
          ? "majority"
          : confirmedPreference(state) === null
            ? "confirming_preferred"
            : "preferred",
      membership: state.membership,
      policy: state.policy,
    };
  };

  const readStatus = Effect.gen(function* () {
    const [state, nowMs, heartbeatError] = yield* Effect.all([
      read,
      Clock.currentTimeMillis,
      Ref.get(heartbeatErrorRef),
    ]);
    const offlineMergeConflicts = yield* provider.listOfflineMergeConflicts.pipe(
      Effect.orElseSucceed(() => []),
    );
    const ambiguousFailover =
      state.policy.failoverHostId === null &&
      state.hosts.filter(
        (host) =>
          host.hostId !== config.localHost.hostId &&
          state.membership.voters.includes(host.hostId) &&
          tessEntityMachineReady(host.machineSetup),
      ).length > 1;
    const skewViolation = [...(yield* Ref.get(clockOffsetsRef)).values()].some(
      (entry) =>
        Math.abs(entry.offsetMs) > leaseSkewMarginMs &&
        Math.abs(nowMs - entry.measuredAtMs) <= config.heartbeatIntervalMs * 5,
    );
    const status = {
      ...statusFrom(state, nowMs),
      offlineMergeConflicts,
      failoverSecretsWarning: ambiguousFailover
        ? "failover without connector secrets: pick a failover machine"
        : null,
      clockSkewWarning: skewViolation ? "clock skew too large" : null,
      offlineMergeRejection: yield* Ref.get(offlineMergeRejectionRef),
    };
    if (
      status.localRole === "active" &&
      status.lease !== null &&
      (yield* Ref.get(fencedLocalGenerationsRef)).has(status.lease.generation)
    ) {
      return {
        ...status,
        activeHostId: null,
        localRole: "standby" as const,
        follow: { ...status.follow, activeHostId: null, urls: [] },
        heartbeatError,
      };
    }
    return { ...status, heartbeatError };
  });

  const publishStatus = Effect.gen(function* () {
    const status = yield* readStatus;
    yield* PubSub.publish(pubsub, { type: "status_changed", status }).pipe(Effect.ignore);
    yield* PubSub.publish(pubsub, { type: "follow", follow: status.follow }).pipe(Effect.ignore);
    return status;
  });

  const publishMigration = (migration: TessMigrationRecord) =>
    PubSub.publish(pubsub, { type: "migration", migration }).pipe(Effect.ignore);

  const updateMigration = Effect.fn("TessEntityService.updateMigration")(function* (
    migration: TessMigrationRecord,
    phase: TessMigrationPhase,
    patch?: Partial<TessMigrationRecord>,
  ) {
    const updatedAt = yield* nowIso;
    const next: TessMigrationRecord = {
      ...migration,
      ...patch,
      phase,
      updatedAt,
      completedAt: phase === "completed" || phase === "failed" ? updatedAt : migration.completedAt,
    };
    yield* update((state) => ({
      ...state,
      migrations: upsertMigration(state.migrations, next),
    }));
    yield* publishMigration(next);
    yield* publishStatus;
    return next;
  });

  // Clocks across machines skew. The holder fences itself this much before the nominal
  // expiry, and a host that may take the lease alone waits this much past it, so the two
  // sides can never both believe they own Tess inside the skew window.
  const leaseSkewMarginMs = config.leaseSkewMarginMs ?? Math.max(config.leaseDurationMs / 4, 5000);

  const localLeaseLive = (state: TessEntityStoredState, nowMs: number) =>
    state.lease !== null &&
    state.lease.hostId === config.localHost.hostId &&
    millis(state.lease.expiresAt) - leaseSkewMarginMs > nowMs &&
    !awaitingActivation(state);

  const assertActive = Effect.gen(function* () {
    const [state, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (
      !localLeaseLive(state, nowMs) ||
      (state.lease !== null &&
        (yield* Ref.get(fencedLocalGenerationsRef)).has(state.lease.generation))
    ) {
      return yield* entityError(
        "not_active",
        "Tess is not active on this host, or its lease has expired.",
        { hostId: config.localHost.hostId },
      );
    }
    if (state.lease === null) {
      return yield* entityError("not_active", "Tess has no active lease on this host.");
    }
    return state.lease;
  });

  const restoreLatestState = (state: TessEntityPortableState) =>
    provider.restore(withoutLocalCredentials(state));

  const acceptChange = Effect.fn("TessEntityService.acceptChange")(function* (
    input: TessEntityChange,
    sender?: string,
  ) {
    yield* reconcileLease;
    const change = publicChange(input);
    const current = yield* read;
    if (
      sender !== undefined &&
      (current.lease?.hostId !== sender ||
        !current.membership.voters.includes(sender) ||
        (change.generation >= current.lease.generation &&
          (change.hostId !== sender || change.generation !== current.lease.generation)))
    ) {
      return yield* entityError(
        "invalid_state",
        "The change is not authorized by the current lease holder.",
      );
    }
    const existing = current.changes.find((candidate) => candidate.sequence === change.sequence);
    if (
      existing !== undefined &&
      existing.generation === change.generation &&
      encodePortableState(existing.state) === encodePortableState(change.state)
    ) {
      return;
    }
    if (existing !== undefined && change.generation < existing.generation) {
      return yield* entityError(
        "stale_generation",
        `Change ${change.sequence} carries generation ${change.generation}, but this host already has generation ${existing.generation} at that sequence.`,
      );
    }
    const replacesDivergentHistory =
      existing !== undefined &&
      change.generation < current.highestGeneration &&
      fencedHistory(current, change.sequence, change.generation);
    if (
      existing !== undefined &&
      existing.generation === change.generation &&
      encodePortableState(existing.state) !== encodePortableState(change.state) &&
      !replacesDivergentHistory
    ) {
      return yield* entityError(
        "invalid_state",
        `Change ${change.sequence} conflicts within generation ${change.generation}.`,
      );
    }
    if (!acceptsGeneration(current, change.sequence, change.generation)) {
      return yield* entityError(
        "stale_generation",
        `Change ${change.sequence} carries generation ${change.generation}, below fenced generation ${current.highestGeneration}.`,
      );
    }
    const headSequence = current.changes.reduce(
      (latest, candidate) => Math.max(latest, candidate.sequence),
      0,
    );
    if (
      existing !== undefined &&
      encodePortableState(existing.state) !== encodePortableState(change.state) &&
      (existing.generation < change.generation || replacesDivergentHistory)
    ) {
      yield* quarantineOfflineChanges([existing]);
    }
    if (change.sequence >= headSequence) {
      yield* restoreLatestState(change.state);
    }
    store.update(fallback, (state) => ({
      ...state,
      changes: appendChange(
        state.changes.filter(
          (candidate) =>
            candidate.sequence !== change.sequence &&
            (candidate.sequence < change.sequence || candidate.generation >= change.generation),
        ),
        change,
      ),
    }));
    yield* PubSub.publish(pubsub, {
      type: "replication",
      hostId: config.localHost.hostId,
      sequence: change.sequence,
    }).pipe(Effect.ignore);
  });

  const acceptSnapshot = Effect.fn("TessEntityService.acceptSnapshot")(function* (
    snapshot: TessEntitySnapshot,
  ) {
    if (snapshot.sequence === 0) return;
    const beforeSnapshot = yield* read;
    yield* quarantineOfflineChanges(
      beforeSnapshot.changes.filter(
        (change) =>
          change.generation < snapshot.generation && change.hostId !== snapshot.sourceHostId,
      ),
    );
    yield* acceptChange({
      sequence: snapshot.sequence,
      generation: snapshot.generation,
      hostId: snapshot.sourceHostId,
      createdAt: snapshot.createdAt,
      kind: "state",
      state: snapshot.state,
    });
    yield* publishStatus;
  });

  const acceptChanges = Effect.fn("TessEntityService.acceptChanges")(function* (
    changes: ReadonlyArray<TessEntityChange>,
    sender?: string,
  ) {
    const ordered = [...changes].sort((left, right) => left.sequence - right.sequence);
    for (const change of ordered) {
      yield* acceptChange(change, sender);
    }
    yield* publishStatus;
  });

  const replicationPack = Effect.fn("TessEntityService.replicationPack")(function* (
    sequence: number,
  ) {
    const state = yield* read;
    const changes = state.changes.filter((change) => change.sequence > sequence).map(publicChange);
    const first = state.changes[0];
    if (first === undefined) {
      const createdAt = yield* nowIso;
      return {
        snapshot: {
          sequence: 0,
          generation: state.highestGeneration,
          createdAt,
          sourceHostId: config.localHost.hostId,
          state: emptyTessEntityPortableState,
        } satisfies TessEntitySnapshot,
        changes: [],
      };
    }
    return { snapshot: snapshotFromChange(first, config.localHost.hostId), changes };
  });

  const sendContinuousReplicationTo = Effect.fn("TessEntityService.sendContinuousReplicationTo")(
    function* (target: TessEntityHost, throughSequence?: number) {
      const state = yield* read;
      const first = state.changes[0];
      if (first === undefined) return 0;
      const wanted = state.changes.filter(
        (change) =>
          change.sequence > target.stateVersion &&
          (throughSequence === undefined || change.sequence <= throughSequence),
      );
      if (wanted.length === 0) return target.stateVersion;
      if (target.stateVersion < first.sequence) {
        yield* transport
          .installSnapshot(target, snapshotFromChange(first, config.localHost.hostId))
          .pipe(
            Effect.mapError((error) =>
              entityError("host_unreachable", error.message, { hostId: target.hostId }),
            ),
          );
      }
      const streamAfter = Math.max(target.stateVersion, first.sequence);
      const stream = wanted.filter((change) => change.sequence > streamAfter);
      if (stream.length > 0) {
        yield* transport
          .appendChanges(target, stream.map(publicChange))
          .pipe(
            Effect.mapError((error) =>
              entityError("host_unreachable", error.message, { hostId: target.hostId }),
            ),
          );
      }
      const last = wanted[wanted.length - 1];
      if (last === undefined) return target.stateVersion;
      const reached = last.sequence;
      const syncedAt = yield* nowIso;
      yield* update((current) => ({
        ...current,
        hosts: upsertHost(current.hosts, {
          ...target,
          stateVersion: reached,
          stateGeneration: last.generation,
          lastStateSyncAt: syncedAt,
          reachable: true,
        }),
      }));
      return reached;
    },
  );

  const sendReplicationTo = Effect.fn("TessEntityService.sendReplicationTo")(function* (
    target: TessEntityHost,
    throughSequence?: number,
  ) {
    const state = yield* read;
    const first = state.changes[0];
    if (first === undefined) return 0;
    const currentGeneration = stateGeneration(state);
    const targetGeneration = target.stateGeneration ?? 0;
    const latest = state.changes[state.changes.length - 1];
    if (latest !== undefined && targetGeneration < currentGeneration) {
      // First preserve ordered continuity. If scalar versions collide because the target ran an
      // independent owner history, the continuous install conflicts; then the newest complete
      // snapshot is the authoritative convergence point and the target's offline suffix merges.
      const installLatest = Effect.gen(function* () {
        const syncedAt = yield* nowIso;
        yield* transport
          .installSnapshot(target, snapshotFromChange(latest, config.localHost.hostId))
          .pipe(
            Effect.mapError((error) =>
              entityError("host_unreachable", error.message, { hostId: target.hostId }),
            ),
          );
        yield* update((current) => ({
          ...current,
          hosts: upsertHost(current.hosts, {
            ...target,
            stateVersion: latest.sequence,
            stateGeneration: latest.generation,
            lastStateSyncAt: syncedAt,
            reachable: true,
          }),
        }));
        return latest.sequence;
      });
      if (target.stateVersion >= latest.sequence) return yield* installLatest;
      return yield* sendContinuousReplicationTo(target, throughSequence).pipe(
        Effect.catchIf(
          (error) => error.detail.includes("conflicts within generation"),
          () => installLatest,
        ),
      );
    }
    return yield* sendContinuousReplicationTo(target, throughSequence);
  });

  const appendLocalState = Effect.fn("TessEntityService.appendLocalState")(function* (
    state: TessEntityPortableState,
  ) {
    const lease = yield* assertActive;
    const createdAt = yield* nowIso;
    const current = yield* read;
    const change: TessEntityChange = {
      sequence: stateVersion(current) + 1,
      generation: lease.generation,
      hostId: config.localHost.hostId,
      createdAt,
      kind: "state",
      state,
    };
    store.update(fallback, (stored) => ({
      ...stored,
      changes: appendChange(stored.changes, change),
      highestGeneration: Math.max(stored.highestGeneration, change.generation),
    }));
    yield* Ref.set(replicationFingerprintRef, replicationFingerprint(state));
    yield* publishStatus;
    return change;
  });

  /** Keeps a fenced branch durable until the current owner proves it merged the branch exactly once. */
  const quarantineOfflineChanges = Effect.fn("TessEntityService.quarantineOfflineChanges")(
    function* (changes: ReadonlyArray<TessEntityChange>) {
      if (changes.length === 0) return;
      const createdAt = yield* nowIso;
      yield* update((state) => {
        let pending = [...state.pendingOfflineMerges];
        for (const change of changes) {
          const batchId = `offline-${change.hostId}-${change.generation}`;
          const existing = pending.find((candidate) => candidate.batchId === batchId);
          if (existing === undefined) {
            pending.push({
              batchId,
              sourceHostId: config.localHost.hostId,
              createdAt,
              changes: [change],
            });
          } else if (
            !existing.changes.some((candidate) => candidate.sequence === change.sequence)
          ) {
            pending = pending.map((candidate) =>
              candidate === existing
                ? { ...candidate, changes: [...candidate.changes, change] }
                : candidate,
            );
          }
        }
        return { ...state, pendingOfflineMerges: pending };
      });
    },
  );

  const applyOfflineMergeBatch = Effect.fn("TessEntityService.applyOfflineMergeBatch")(function* (
    batch: TessEntityOfflineMergeBatch,
  ) {
    const lease = yield* assertActive;
    const replyActive =
      config.hasActiveReply === undefined
        ? false
        : yield* config.hasActiveReply.pipe(Effect.orElseSucceed(() => false));
    if (replyActive) {
      return {
        accepted: false,
        mergedSequence: null,
        reason: "Tess is replying; the offline branch will merge at the next quiet boundary.",
      } satisfies TessEntityMergeOfflineResponse;
    }
    let merged = yield* provider.capture.pipe(
      Effect.mapError((error) =>
        entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
      ),
    );
    const before = encodePortableState(merged);
    const ordered = [...batch.changes]
      .filter((change) => change.generation < lease.generation)
      .sort(
        (left, right) =>
          left.sequence - right.sequence ||
          left.generation - right.generation ||
          left.hostId.localeCompare(right.hostId),
      );
    if (ordered.length === 0) {
      return {
        accepted: false,
        mergedSequence: null,
        reason: "The fencing generation is not visible here yet; retry the offline merge.",
      } satisfies TessEntityMergeOfflineResponse;
    }
    const discarded: Array<{
      readonly kind: "settings" | "kernelDatabase";
      readonly content: unknown;
    }> = [];
    for (const change of ordered) {
      // Committed wins these opaque scalars, so a divergent copy present on both sides is
      // dropped here. Losing offline writes must never be silent: keep a bounded copy.
      if (
        merged.settings !== undefined &&
        change.state.settings !== undefined &&
        conflictJsonString(merged.settings) !== conflictJsonString(change.state.settings)
      ) {
        discarded.push({ kind: "settings", content: change.state.settings });
      }
      if (
        merged.kernelDatabase !== undefined &&
        change.state.kernelDatabase !== undefined &&
        conflictJsonString(merged.kernelDatabase) !==
          conflictJsonString(change.state.kernelDatabase)
      ) {
        discarded.push({ kind: "kernelDatabase", content: change.state.kernelDatabase });
      }
      merged = mergeTessEntityPortableStates(merged, change.state);
    }
    if (encodePortableState(merged) === before) {
      return {
        accepted: true,
        mergedSequence: null,
        reason: "The offline branch is already represented.",
      } satisfies TessEntityMergeOfflineResponse;
    }
    // Validate before mutating: capture caps home files and voice stores at 24 MiB each, so a
    // union past either cap could never be recaptured. Rejecting as a terminal no-op drops
    // the batch so the peer stops retrying it.
    const decodedBytes = (prefix: string) =>
      merged.artifacts
        .filter((artifact) => artifact.path.startsWith(prefix))
        .reduce((total, artifact) => total + Buffer.from(artifact.bytesBase64, "base64").length, 0);
    const cappedBytes = Math.max(
      decodedBytes("home/"),
      decodedBytes(TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX),
    );
    if (cappedBytes > TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES) {
      const at = yield* nowIso;
      yield* Ref.set(offlineMergeRejectionRef, {
        at,
        reason: `offline merge rejected: too large (${cappedBytes} bytes)`,
        sizeBytes: cappedBytes,
      });
      return {
        accepted: true,
        mergedSequence: null,
        reason:
          "The offline branch is too large to merge without exceeding the home snapshot limit.",
      } satisfies TessEntityMergeOfflineResponse;
    }

    // Offline branches never contribute settings or the kernel database, and the committed
    // capture is only a snapshot: restoring it would overwrite writes that landed after the
    // capture and garbage-collect the secrets the settings snapshot references.
    const restorable = { ...merged };
    delete restorable.settings;
    delete restorable.kernelDatabase;
    // Write the discarded divergent copies before any mutation: temp file, fsync, rename.
    // A failed write fails the merge so the peer retries, and an orphan copy left by a crash
    // between the write and the commit is harmless because retries de-dupe by content hash.
    if (discarded.length > 0) {
      const at = yield* nowIso;
      yield* Effect.forEach(
        discarded,
        (entry) =>
          provider.recordOfflineMergeConflict({
            at,
            sourceHostId: batch.sourceHostId,
            kind: entry.kind,
            contentJson: conflictJsonString(entry.content),
          }),
        { concurrency: 1, discard: true },
      );
    }
    yield* restoreLatestState(restorable);
    // Append a fresh capture, not `merged`: the merge-time capture predates any settings or
    // kernel write that landed during the merge, and peers must never receive that snapshot.
    const recaptured = yield* provider.capture.pipe(
      Effect.mapError((error) =>
        entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
      ),
    );
    const change = yield* appendLocalState(recaptured);
    return {
      accepted: true,
      mergedSequence: change.sequence,
      reason: null,
    } satisfies TessEntityMergeOfflineResponse;
  });

  const flushOfflineMerges = Effect.fn("TessEntityService.flushOfflineMerges")(function* () {
    const [state, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (state.pendingOfflineMerges.length === 0 || state.lease === null) return;
    if (millis(state.lease.expiresAt) <= nowMs) return;
    const target =
      state.lease.hostId === config.localHost.hostId
        ? localHost(state)
        : hostById(state.hosts, state.lease.hostId);
    if (target === null) return;
    yield* Effect.forEach(
      state.pendingOfflineMerges,
      (batch) =>
        Effect.gen(function* () {
          const response =
            state.lease?.hostId === config.localHost.hostId
              ? yield* applyOfflineMergeBatch(batch).pipe(Effect.orElseSucceed(() => null))
              : yield* transport
                  .mergeOfflineChanges(target, {
                    ...batch,
                    changes: batch.changes.map(publicChange),
                  })
                  .pipe(Effect.orElseSucceed(() => null));
          if (response?.accepted !== true) return;
          yield* update((current) => ({
            ...current,
            pendingOfflineMerges: current.pendingOfflineMerges.filter(
              (candidate) => candidate !== batch,
            ),
          }));
        }),
      { concurrency: 1, discard: true },
    );
  });

  const writeLeaseEverywhere = Effect.fn("TessEntityService.writeLeaseEverywhere")(function* (
    lease: TessEntityLease,
    voters: ReadonlyArray<TessEntityHost>,
    minimumRemoteVotes = 0,
    allowSolo = false,
    renewing?: TessEntityLease,
  ) {
    const deadline = renewing ? millis(renewing.expiresAt) - leaseSkewMarginMs : undefined;
    const remaining =
      deadline === undefined ? Infinity : deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return [];
    // Leave time to persist the vote or stop local work before our old lease becomes unsafe.
    const voteBudget = Math.min(config.leaseDurationMs / 4, Math.floor(remaining / 2));
    const remoteVoters = voters.filter((host) => host.hostId !== config.localHost.hostId);
    const results = yield* Effect.forEach(
      remoteVoters,
      (host) =>
        transport.writeLease(host, lease).pipe(
          Effect.map((response) => ({
            hostId: host.hostId,
            accepted: response.accepted,
            reason: response.reason,
          })),
          Effect.timeout(Duration.millis(voteBudget)),
          Effect.orElseSucceed(() => ({
            hostId: host.hostId,
            accepted: false,
            reason: "unreachable" as string | null,
          })),
        ),
      { concurrency: "unbounded" },
    );
    if (
      voters.some((host) => host.hostId === config.localHost.hostId) &&
      (results.filter((vote) => vote.accepted).length >= minimumRemoteVotes ||
        (allowSolo && results.every((vote) => vote.accepted || vote.reason === "unreachable")))
    ) {
      const response = yield* writeLeaseLocally(lease, undefined, false, renewing);
      return [
        ...results,
        { hostId: config.localHost.hostId, accepted: response.accepted, reason: response.reason },
      ];
    }
    return results;
  });

  const hasLeaseVotes = (
    votes: ReadonlyArray<{ readonly accepted: boolean; readonly reason: string | null }>,
    quorum: number,
    allowSolo: boolean,
  ) =>
    votes.filter((vote) => vote.accepted).length >= quorum ||
    (allowSolo &&
      votes.some((vote) => vote.accepted) &&
      votes.every((vote) => vote.accepted || vote.reason === "unreachable"));

  const rollbackDivergentChanges = Effect.fn("TessEntityService.rollbackDivergentChanges")(
    function* (lease: TessEntityLease) {
      const current = yield* read;
      const retained = current.changes.filter(
        (change) => change.generation >= lease.generation || change.sequence <= lease.stateVersion,
      );
      if (retained.length === current.changes.length) return;
      yield* quarantineOfflineChanges(
        current.changes.filter((change) => !retained.includes(change)),
      );
      const base = [...retained]
        .filter(
          (change) => change.generation < lease.generation && change.sequence <= lease.stateVersion,
        )
        .sort((left, right) => right.sequence - left.sequence)[0];
      yield* provider
        .restore(withoutLocalCredentials(base?.state ?? emptyTessEntityPortableState))
        .pipe(
          Effect.mapError((error) =>
            entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
          ),
        );
      yield* update((state) => ({ ...state, changes: retained }));
      yield* PubSub.publish(pubsub, {
        type: "replication",
        hostId: config.localHost.hostId,
        sequence: lease.stateVersion,
      }).pipe(Effect.ignore);
    },
  );

  const reconcileLease = reconciliationLock.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* read;
      const pending = current.pendingReconciliation;
      if (pending === null) return;
      const previousGeneration = pending.previousLocalGeneration;
      if (previousGeneration !== null) {
        yield* fenceLocalRuntime(pending.lease.generation);
        const live = yield* provider.capture.pipe(
          Effect.mapError((error) => entityError("invalid_state", error.message)),
        );
        const recorded = current.changes.at(-1)?.state.artifacts ?? [];
        const artifacts = live.artifacts.filter(
          (artifact) =>
            !recorded.some(
              (entry) => entry.path === artifact.path && entry.sha256 === artifact.sha256,
            ),
        );
        if (artifacts.length > 0) {
          yield* quarantineOfflineChanges([
            {
              sequence: stateVersion(current) + 1,
              generation: previousGeneration,
              hostId: config.localHost.hostId,
              createdAt: yield* nowIso,
              kind: "state",
              state: { ...emptyTessEntityPortableState, artifacts },
            },
          ]);
        }
      }
      yield* rollbackDivergentChanges(pending.lease);
      yield* update((state) =>
        state.pendingReconciliation?.lease.generation === pending.lease.generation
          ? { ...state, pendingReconciliation: null }
          : state,
      );
    }),
  );

  const writeLeaseLocally = Effect.fn("TessEntityService.writeLeaseLocally")(function* (
    lease: TessEntityLease,
    sender?: string,
    peerVote = false,
    renewing?: TessEntityLease,
  ) {
    const clock = yield* Clock.Clock;
    let rejection: string | null = null;
    const next = store.update(fallback, (state) => {
      const nowMs = clock.currentTimeMillisUnsafe();
      if (
        renewing &&
        (state.lease?.generation !== renewing.generation ||
          state.lease.expiresAt !== renewing.expiresAt ||
          !localLeaseLive(state, nowMs) ||
          Ref.getUnsafe(fencedLocalGenerationsRef).has(renewing.generation))
      ) {
        rejection = "the previous local lease is no longer current";
        return state;
      }
      if (
        sender !== undefined &&
        (!state.membership.voters.includes(sender) ||
          (lease.hostId !== sender && state.lease?.hostId !== sender))
      ) {
        rejection = "lease is not authorized by a voting member";
        return state;
      }
      if (millis(lease.expiresAt) <= nowMs) {
        rejection = "lease expired before the vote";
        return state;
      }
      if (
        sender !== undefined &&
        state.lease !== null &&
        millis(state.lease.expiresAt) > nowMs &&
        state.lease.hostId !== lease.hostId &&
        state.lease.hostId !== sender &&
        (state.lease.membershipEpoch ?? 0) === state.membership.epoch
      ) {
        rejection = "the previous owner still holds a live lease";
        return state;
      }
      if (state.pin.hostId !== null && state.pin.hostId !== lease.hostId) {
        rejection = `pinned to ${state.pin.hostId}`;
        return state;
      }
      const leaseEpoch = lease.membershipEpoch ?? 0;
      if (leaseEpoch < state.membership.epoch) {
        rejection = `stale membership epoch ${leaseEpoch}`;
        return state;
      }
      if (
        state.membership.voters.length > 0 &&
        (!state.membership.voters.includes(lease.hostId) ||
          lease.voters.some((hostId) => !state.membership.voters.includes(hostId)))
      ) {
        rejection = `lease does not belong to membership epoch ${state.membership.epoch}`;
        return state;
      }
      if (
        state.lease?.generation === lease.generation &&
        millis(lease.expiresAt) < millis(state.lease.expiresAt)
      ) {
        rejection = "stale lease expiration";
        return state;
      }
      if (lease.generation < state.highestGeneration) {
        rejection = `stale generation ${lease.generation}`;
        return state;
      }
      // Equal generations must never mean two different owners. Quorum intersection only works
      // when the shared voter refuses the second candidate instead of replacing the first.
      if (
        lease.generation === state.highestGeneration &&
        state.lease !== null &&
        state.lease.hostId !== lease.hostId
      ) {
        rejection = `conflicting generation ${lease.generation} lease for ${state.lease.hostId}`;
        return state;
      }
      const previousOwner = state.lease?.hostId;
      const pendingActivation =
        peerVote &&
        lease.generation > state.highestGeneration &&
        lease.hostId === config.localHost.hostId &&
        previousOwner !== undefined &&
        previousOwner !== lease.hostId
          ? { generation: lease.generation, sourceHostId: previousOwner }
          : state.pendingActivation?.generation === lease.generation
            ? state.pendingActivation
            : null;
      return {
        ...state,
        lease,
        pendingActivation,
        pendingReconciliation:
          lease.generation > state.highestGeneration
            ? {
                lease,
                previousLocalGeneration:
                  state.pendingReconciliation?.previousLocalGeneration ??
                  (previousOwner === config.localHost.hostId && lease.hostId !== previousOwner
                    ? (state.lease?.generation ?? null)
                    : null),
              }
            : state.pendingReconciliation,
        highestGeneration: lease.generation,
        generationCuts: recordGenerationCut(state.generationCuts, lease),
      };
    });
    if (rejection !== null) {
      return {
        accepted: false,
        highestGeneration: next.highestGeneration,
        reason: rejection,
      } satisfies TessEntityWriteLeaseResponse;
    }
    yield* publishStatus;
    return {
      accepted: true,
      highestGeneration: lease.generation,
      reason: null,
    } satisfies TessEntityWriteLeaseResponse;
  });

  const writePinEverywhere = Effect.fn("TessEntityService.writePinEverywhere")(function* (
    pin: TessEntityPin,
    voters: ReadonlyArray<TessEntityHost>,
  ) {
    const ordered = [
      ...voters.filter((host) => host.hostId !== config.localHost.hostId),
      ...voters.filter((host) => host.hostId === config.localHost.hostId),
    ];
    const results = yield* Effect.forEach(
      ordered,
      (host) =>
        host.hostId === config.localHost.hostId
          ? Effect.gen(function* () {
              const accepted = yield* writePinLocally(pin);
              return accepted.accepted;
            })
          : transport.writePin(host, pin).pipe(
              Effect.map((response) => response.accepted),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 1 },
    );
    return results.filter(Boolean).length;
  });

  const writePinLocally = Effect.fn("TessEntityService.writePinLocally")(function* (
    pin: TessEntityPin,
  ) {
    let rejection: string | null = null;
    const next = store.update(fallback, (state) => {
      if (pin.revision < state.pin.revision) {
        rejection = `stale pin revision ${pin.revision}`;
        return state;
      }
      if (
        pin.revision === state.pin.revision &&
        (pin.hostId !== state.pin.hostId || pin.reason !== state.pin.reason)
      ) {
        rejection = `conflicting pin revision ${pin.revision}`;
        return state;
      }
      return { ...state, pin };
    });
    if (rejection !== null) {
      return {
        accepted: false,
        highestRevision: next.pin.revision,
        reason: rejection,
      } satisfies TessEntityWritePinResponse;
    }
    yield* publishStatus;
    return {
      accepted: true,
      highestRevision: pin.revision,
      reason: null,
    } satisfies TessEntityWritePinResponse;
  });

  const rollbackUnquorumedPin = (pin: TessEntityPin, previousPin: TessEntityPin) =>
    update((state) => {
      if (state.pin.revision !== pin.revision) return state;
      return { ...state, pin: previousPin };
    });

  const rollbackUnquorumedLease = (lease: TessEntityLease, previousLease: TessEntityLease | null) =>
    update((state) => {
      if (state.lease?.generation !== lease.generation || state.lease.hostId !== lease.hostId) {
        return state;
      }
      // The generation stays fenced even when the lease did not earn its quorum. Only the
      // ownership claim rolls back; a newer generation never returns to circulation.
      return { ...state, lease: previousLease };
    });

  const acquireLease = Effect.fn("TessEntityService.acquireLease")(function* (input: {
    readonly hostId: string;
    readonly generation?: number;
    readonly stateVersion: number;
    readonly voters: ReadonlyArray<TessEntityHost>;
  }) {
    const current = yield* read;
    const generation = input.generation ?? current.highestGeneration + 1;
    const nowMs = yield* Clock.currentTimeMillis;
    const ttl = config.leaseDurationMs;
    const voterIds = input.voters.map((host) => host.hostId);
    const lease: TessEntityLease = {
      hostId: input.hostId,
      generation,
      fencingToken: generation,
      stateVersion: input.stateVersion,
      acquiredAt: iso(nowMs),
      expiresAt: iso(nowMs + ttl),
      voters: voterIds,
      membershipEpoch: current.membership.epoch,
    };
    const quorum = quorumSizeFor(current);
    const allowSolo =
      input.hostId === config.localHost.hostId && mayHoldLeaseAlone(current, input.hostId);
    const results = yield* writeLeaseEverywhere(lease, input.voters, quorum - 1, allowSolo);
    const accepted = results.filter((result) => result.accepted).length;
    const acceptedLocally = results.some(
      (vote) => vote.accepted && vote.hostId === config.localHost.hostId,
    );
    if (!acceptedLocally || !hasLeaseVotes(results, quorum, allowSolo)) {
      if (acceptedLocally) yield* rollbackUnquorumedLease(lease, current.lease);
      const rejected = results
        .filter((result) => !result.accepted)
        .map((result) => `${result.hostId}: ${result.reason ?? "no reason"}`)
        .join("; ");
      return yield* entityError(
        "quorum_unavailable",
        `Only ${accepted} of ${quorum} required lease voters accepted generation ${generation}${rejected === "" ? "" : ` (${rejected})`}.`,
      );
    }
    return lease;
  });

  const initializeMigration = Effect.fn("TessEntityService.initializeMigration")(function* (
    target: TessEntityHost,
    reason: string,
    sourceVersion: number,
    sourceHostId: string | null = config.localHost.hostId,
  ) {
    const startedAt = yield* nowIso;
    const migration: TessMigrationRecord = {
      migrationId: `migration_${startedAt.replace(/[^0-9]/g, "")}_${target.hostId}`,
      reason,
      sourceHostId,
      targetHostId: target.hostId,
      phase: "preparing",
      generation: null,
      sourceVersion,
      targetVersion: target.stateVersion,
      startedAt,
      updatedAt: startedAt,
      completedAt: null,
      error: null,
    };
    yield* update((state) => ({
      ...state,
      migrations: upsertMigration(state.migrations, migration),
    }));
    yield* publishMigration(migration);
    return migration;
  });

  const failMigration = (migration: TessMigrationRecord, error: TessEntityError) =>
    updateMigration(migration, "failed", {
      error: { code: error.code, message: error.message },
    }).pipe(Effect.ignore, Effect.andThen(Effect.fail(error)));

  const moveNow: TessEntityService["Service"]["moveNow"] = Effect.fn("TessEntityService.moveNow")(
    function* (input) {
      return yield* moveLock.withPermits(1)(
        Effect.gen(function* () {
          const initial = yield* read;
          const target = input.targetHostId
            ? hostById(initial.hosts, input.targetHostId)
            : (initial.hosts
                .filter(
                  (host) =>
                    host.hostId !== config.localHost.hostId &&
                    host.reachable &&
                    hostIsVoter(host) &&
                    host.autoMoveOptOut !== true &&
                    tessEntityMachineReady(host.machineSetup) &&
                    (initial.membership.voters.length === 0 ||
                      initial.membership.voters.includes(host.hostId)),
                )
                .sort((left, right) => right.stateVersion - left.stateVersion)[0] ?? null);
          if (target === null) {
            return yield* entityError(
              "host_unknown",
              input.targetHostId
                ? "The target host is not registered."
                : "No reachable voter can receive Tess.",
              { hostId: input.targetHostId ?? "automatic-target" },
            );
          }
          if (!tessEntityMachineReady(target.machineSetup)) {
            return yield* entityError(
              "host_not_ready",
              `Target host ${target.label} is not approved and ready for Tess.`,
              { hostId: target.hostId },
            );
          }
          if (initial.pin.hostId !== null && initial.pin.hostId !== target.hostId) {
            return yield* entityError(
              "pinned",
              `Tess is pinned to ${initial.pin.hostId}; unpin her or choose that host.`,
              { hostId: initial.pin.hostId },
            );
          }
          yield* assertActive;
          let migration = yield* initializeMigration(
            target,
            input.reason ?? "Manual move requested.",
            stateVersion(initial),
          );
          let leaseAcquired = false;
          const run = Effect.gen(function* () {
            // Pre-copy while the source is still alive. The final capture below is smaller only
            // in logical terms—the target is already warm—and the turn boundary remains exact.
            migration = yield* updateMigration(migration, "snapshotting");
            const warmPortable = yield* provider.capture.pipe(
              Effect.mapError((error) =>
                entityError("invalid_state", error.message, { migrationId: migration.migrationId }),
              ),
            );
            const warmChange = yield* appendLocalState(warmPortable);
            migration = yield* updateMigration(migration, "catching_up", {
              sourceVersion: warmChange.sequence,
            });
            const warmReached = yield* sendReplicationTo(target, warmChange.sequence);
            if (warmReached < warmChange.sequence) {
              return yield* entityError(
                "replication_lagged",
                `Target reached version ${warmReached}, below required version ${warmChange.sequence}.`,
                { hostId: target.hostId, migrationId: migration.migrationId },
              );
            }
            migration = yield* updateMigration(migration, "quiescing");
            yield* provider.quiesce.pipe(
              Effect.mapError((error) =>
                entityError("invalid_state", error.message, { migrationId: migration.migrationId }),
              ),
            );
            const portable = yield* provider.capture.pipe(
              Effect.mapError((error) =>
                entityError("invalid_state", error.message, { migrationId: migration.migrationId }),
              ),
            );
            const finalChange = yield* appendLocalState(portable);
            migration = yield* updateMigration(migration, "snapshotting", {
              sourceVersion: finalChange.sequence,
            });
            migration = yield* updateMigration(migration, "catching_up");
            const reached = yield* sendReplicationTo(target, finalChange.sequence);
            if (reached < finalChange.sequence) {
              return yield* entityError(
                "replication_lagged",
                `Target reached version ${reached}, below required version ${finalChange.sequence}.`,
                { hostId: target.hostId, migrationId: migration.migrationId },
              );
            }
            yield* syncConnectorSecrets(target, "move");
            migration = yield* updateMigration(migration, "fencing", {
              targetVersion: reached,
            });
            const current = yield* read;
            const local = localHost(current, finalChange.sequence);
            if (
              current.membership.voters.length > 0 &&
              !current.membership.voters.includes(target.hostId)
            ) {
              return yield* entityError(
                "capability_missing",
                `Target ${target.hostId} is not a voter in membership epoch ${current.membership.epoch}.`,
                { hostId: target.hostId, migrationId: migration.migrationId },
              );
            }
            const voters = chooseVoters(current, [local, target]);
            const lease = yield* acquireLease({
              hostId: target.hostId,
              generation: Math.max(current.highestGeneration, current.lease?.generation ?? 0) + 1,
              stateVersion: finalChange.sequence,
              voters,
            });
            leaseAcquired = true;
            migration = yield* updateMigration(migration, "activating", {
              generation: lease.generation,
            });
            yield* transport
              .activate(target, {
                lease,
                expectedStateVersion: finalChange.sequence,
                migrationId: migration.migrationId,
                migration,
              })
              .pipe(
                Effect.mapError((error) =>
                  entityError("host_unreachable", error.message, {
                    hostId: target.hostId,
                    migrationId: migration.migrationId,
                  }),
                ),
              );
            yield* provider.deactivate.pipe(
              Effect.mapError((error) =>
                entityError("invalid_state", error.message, { migrationId: migration.migrationId }),
              ),
            );
            yield* update((state) => ({ ...state, lease }));
            migration = yield* updateMigration(migration, "following");
            migration = yield* updateMigration(migration, "completed");
            const completedState = yield* read;
            yield* transport
              .heartbeat(target, {
                host: {
                  ...localHost(completedState, finalChange.sequence),
                  lastSeenAt: yield* nowIso,
                },
                lease: completedState.lease,
                pin: completedState.pin,
                migration,
                membership: completedState.membership,
                policy: completedState.policy,
              })
              .pipe(Effect.ignore);
            const status = yield* publishStatus;
            return { migration, status } satisfies TessEntityMoveResponse;
          });
          return yield* run.pipe(
            Effect.catch((error) =>
              (leaseAcquired ? Effect.void : provider.activate.pipe(Effect.ignore)).pipe(
                Effect.andThen(failMigration(migration, error)),
              ),
            ),
          );
        }),
      );
    },
  );

  const setPin: TessEntityService["Service"]["setPin"] = Effect.fn("TessEntityService.setPin")(
    function* (input) {
      const now = yield* nowIso;
      const initial = yield* read;
      if (input.hostId !== null && hostById(initial.hosts, input.hostId) === null) {
        return yield* entityError("host_unknown", "Cannot pin Tess to an unregistered host.", {
          hostId: input.hostId,
        });
      }
      const self = localHost(initial, stateVersion(initial));
      const voters = [
        self,
        ...initial.hosts.filter(
          (host) => host.hostId !== config.localHost.hostId && host.reachable,
        ),
      ];
      const quorum = quorumSizeFor(initial);
      if (voters.length < quorum) {
        return yield* entityError(
          "quorum_unavailable",
          `Only ${voters.length} reachable pin voters; ${quorum} are required.`,
        );
      }
      const previousPin = initial.pin;
      const pin: TessEntityPin = {
        hostId: input.hostId,
        reason: input.reason ?? null,
        revision: initial.pin.revision + 1,
        updatedAt: now,
      };
      const accepted = yield* writePinEverywhere(pin, voters);
      if (accepted < quorum) {
        yield* rollbackUnquorumedPin(pin, previousPin);
        return yield* entityError(
          "quorum_unavailable",
          `Only ${accepted} of ${quorum} required pin voters accepted revision ${pin.revision}.`,
        );
      }
      const next = yield* read;
      const status = yield* publishStatus;
      return { pin: next.pin, status } satisfies TessEntityPinResponse;
    },
  );

  const fenceLocalRuntime = Effect.fn("TessEntityService.fenceLocalRuntime")(function* (
    generation: number,
    expected?: TessEntityLease,
  ) {
    // Claim the exact expiration before yielding to quiesce. A concurrent renewal must
    // either have committed already or observe the fence in its local vote.
    const claimed = yield* Ref.modify(fencedLocalGenerationsRef, (fenced) => {
      if (fenced.has(generation)) return [false, fenced] as const;
      if (expected) {
        const current = store.read(fallback).lease;
        if (current?.generation !== generation || current.expiresAt !== expected.expiresAt)
          return [false, fenced] as const;
      }
      return [true, new Set(fenced).add(generation)] as const;
    });
    if (!claimed) return;
    yield* provider.quiesce.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Tess entity could not quiesce local work while fencing.", {
          error: error.message,
          generation,
        }),
      ),
    );
    yield* provider.deactivate.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Tess entity could not deactivate the local runtime while fencing.", {
          error: error.message,
          generation,
        }),
      ),
    );
  });

  const activateLocal = (generation: number) =>
    activationLock.withPermits(1)(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const current = () => {
          const state = store.read(fallback);
          return (
            state.lease?.hostId === config.localHost.hostId &&
            state.lease.generation === generation &&
            state.highestGeneration === generation &&
            !Ref.getUnsafe(fencedLocalGenerationsRef).has(generation) &&
            millis(state.lease.expiresAt) - leaseSkewMarginMs > clock.currentTimeMillisUnsafe()
          );
        };
        if (!current())
          return yield* entityError("stale_generation", "The activation lease is not current.");
        yield* provider.activate;
        // A concurrent fence may already have deactivated the provider while activate was running.
        if (!current()) {
          const latest = store.read(fallback);
          // A voter change can advance a live local lease without starting a new runtime.
          if (
            latest.lease !== null &&
            latest.lease.generation > generation &&
            latest.highestGeneration === latest.lease.generation &&
            !Ref.getUnsafe(fencedLocalGenerationsRef).has(latest.lease.generation) &&
            localLeaseLive(latest, clock.currentTimeMillisUnsafe())
          ) {
            yield* Ref.set(activationRepairNeededRef, true);
          } else {
            yield* provider.deactivate;
          }
          return yield* entityError("stale_generation", "The lease changed during activation.");
        }
        yield* Ref.set(activationRepairNeededRef, false);
      }),
    );

  const eligibleVoters = (state: TessEntityStoredState): ReadonlyArray<TessEntityHost> => {
    const self = localHost(state);
    const registered = [self, ...state.hosts.filter((host) => host.hostId !== self.hostId)];
    const members =
      state.membership.voters.length > 0
        ? state.membership.voters.flatMap((hostId) => {
            const host = hostId === self.hostId ? self : hostById(state.hosts, hostId);
            return host === null ? [] : [host];
          })
        : registered;
    return uniqueHosts(members).filter(hostIsVoter);
  };

  const chooseVoters = (
    state: TessEntityStoredState,
    preferred: ReadonlyArray<TessEntityHost>,
    options?: { readonly includeUnreachable?: boolean },
  ): ReadonlyArray<TessEntityHost> => {
    // Attempt every member and count the accepts. Slicing to the quorum first wastes a slot on
    // a peer whose reachability is stale, which is exactly what happens after a crash.
    const members = state.membership.voters.length > 0 ? new Set(state.membership.voters) : null;
    return uniqueHosts([...preferred, ...eligibleVoters(state)]).filter(
      (host) =>
        hostIsVoter(host) &&
        (members === null || members.has(host.hostId)) &&
        (options?.includeUnreachable === true ||
          host.reachable ||
          host.hostId === config.localHost.hostId),
    );
  };

  const renewLocalLeaseIfNeeded = Effect.gen(function* () {
    const initial = yield* read;
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      initial.lease?.hostId === config.localHost.hostId &&
      millis(initial.lease.expiresAt) - leaseSkewMarginMs <= nowMs
    ) {
      yield* fenceLocalRuntime(initial.lease.generation, initial.lease);
      return yield* read;
    }
    if (
      !localLeaseLive(initial, nowMs) ||
      initial.lease === null ||
      (yield* Ref.get(fencedLocalGenerationsRef)).has(initial.lease.generation)
    )
      return initial;
    const remainingMs = millis(initial.lease.expiresAt) - nowMs;
    if (remainingMs > config.leaseDurationMs / 2) return initial;
    const version = stateVersion(initial);
    const self = localHost(initial, version);
    const namedVoters = initial.lease.voters.flatMap((hostId) => {
      if (hostId === config.localHost.hostId) return [self];
      const host = hostById(initial.hosts, hostId);
      return host === null ? [] : [host];
    });
    // Include unprobed/unreachable authoritative voters so restart renewal still attempts them
    // via bounded writeLease RPCs before remote heartbeats have probed reachability.
    const voters = chooseVoters(initial, [self, ...namedVoters], { includeUnreachable: true });
    if (voters.length === 0) return initial;
    const renewed: TessEntityLease = {
      ...initial.lease,
      expiresAt: iso(nowMs + config.leaseDurationMs),
      voters: voters.map((host) => host.hostId),
      membershipEpoch: initial.membership.epoch,
    };
    const quorum = quorumSizeFor(initial);
    const allowSolo = mayHoldLeaseAlone(initial, config.localHost.hostId);
    const results = yield* writeLeaseEverywhere(
      renewed,
      voters,
      quorum - 1,
      allowSolo,
      initial.lease,
    );
    const acceptedLocally = results.some(
      (vote) => vote.accepted && vote.hostId === config.localHost.hostId,
    );
    if (!acceptedLocally || !hasLeaseVotes(results, quorum, allowSolo)) {
      if (acceptedLocally) yield* rollbackUnquorumedLease(renewed, initial.lease);
      yield* fenceLocalRuntime(renewed.generation, initial.lease);
    }
    return yield* read;
  });

  const connectorVersions = new Map<string, string>();
  const syncConnectorSecrets = Effect.fn("TessEntityService.syncConnectorSecrets")(function* (
    target: TessEntityHost,
    purpose: "move" | "failover",
  ) {
    const force = purpose === "move";
    const secrets = yield* provider.exportConnectorSecrets.pipe(
      Effect.mapError((error) => entityError("invalid_state", error.message)),
    );
    if (secrets.length === 0) return;
    const fingerprint = NodeCrypto.createHash("sha256");
    for (const secret of secrets) {
      fingerprint.update(secret.secretName).update("\0").update(secret.valueBase64).update("\0");
    }
    const version = fingerprint.digest("hex");
    if (!force && connectorVersions.get(target.hostId) === version) return;
    const handoffFailure = (error: TessEntityTransportError) =>
      entityError(
        "host_unreachable",
        `Connector secret handoff to ${target.hostId} failed: ${error.message}`,
        { hostId: target.hostId },
      );
    const prepared = yield* transport
      .prepareSecretHandoff(target)
      .pipe(Effect.mapError(handoffFailure));
    const encrypted = yield* Effect.try({
      try: () => encryptConnectorSecrets(secrets, prepared.publicKey, prepared.handoffId),
      catch: () =>
        entityError("invalid_state", "Could not encrypt connector secrets for the target."),
    });
    // Re-check the target against the current membership right before the secrets cross:
    // a membership or failover change since this sync started must not deliver them.
    const fresh = yield* read;
    const stillEligible =
      purpose === "move"
        ? fresh.membership.voters.length === 0 || fresh.membership.voters.includes(target.hostId)
        : fresh.membership.voters.includes(target.hostId) &&
          secretSyncFailoverHostId(fresh) === target.hostId;
    if (!stillEligible) {
      return yield* entityError(
        "invalid_state",
        `Connector secret handoff target ${target.hostId} is no longer eligible.`,
        { hostId: target.hostId },
      );
    }
    yield* transport
      .receiveSecretHandoff(target, { ...encrypted, purpose })
      .pipe(Effect.mapError(handoffFailure));
    connectorVersions.set(target.hostId, version);
  });

  const replicateActiveState = Effect.gen(function* () {
    const [current, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (
      !localLeaseLive(current, nowMs) ||
      (current.lease !== null &&
        (yield* Ref.get(fencedLocalGenerationsRef)).has(current.lease.generation))
    )
      return;
    const providerError = (error: TessEntityStateProviderError) =>
      entityError("invalid_state", error.message, { hostId: config.localHost.hostId });
    const generationNeedsAnchor =
      current.lease !== null && current.lease.generation > stateGeneration(current);
    const signature = yield* provider.changeSignature.pipe(Effect.mapError(providerError));
    const unchanged = !generationNeedsAnchor && (yield* Ref.get(captureSignatureRef)) === signature;
    const portable = unchanged
      ? null
      : yield* provider.capture.pipe(Effect.mapError(providerError));
    const changed =
      portable !== null &&
      ((yield* Ref.get(replicationFingerprintRef)) !== replicationFingerprint(portable) ||
        generationNeedsAnchor);
    const change = changed ? yield* appendLocalState(portable) : null;
    if (portable !== null) yield* Ref.set(captureSignatureRef, signature);
    const refreshed = yield* read;
    const targets = refreshed.hosts
      .filter((host) => host.hostId !== config.localHost.hostId && host.reachable)
      .sort((left, right) => {
        const preferred = refreshed.policy.failoverHostId;
        const leftPreferred = left.hostId === preferred ? 0 : 1;
        const rightPreferred = right.hostId === preferred ? 0 : 1;
        return leftPreferred - rightPreferred || left.hostId.localeCompare(right.hostId);
      });
    yield* Effect.forEach(
      targets,
      (host) =>
        sendReplicationTo(host, change?.sequence).pipe(
          Effect.tap(() =>
            host.hostId === secretSyncFailoverHostId(refreshed) &&
            refreshed.membership.voters.includes(host.hostId) &&
            tessEntityMachineReady(host.machineSetup)
              ? syncConnectorSecrets(host, "failover")
              : Effect.void,
          ),
          Effect.catch((error) =>
            Effect.logWarning("Tess entity replication target unavailable", {
              hostId: host.hostId,
              error: error.message,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  }).pipe(Effect.withSpan("TessEntityService.replicateActiveState"));

  const resourcePressure = (
    resources: NonNullable<TessEntityHost["resources"]>,
    policy: TessEntityStoredState["policy"],
  ) => {
    const loadPerCore = resources.load1 / Math.max(resources.cpuCount ?? 1, 1);
    return {
      high:
        resources.cpuPercent >= policy.highCpuPercent ||
        resources.memoryPercent >= policy.highMemoryPercent ||
        loadPerCore >= policy.highLoadPerCore,
      released:
        resources.cpuPercent <= policy.releaseCpuPercent &&
        resources.memoryPercent <= policy.releaseMemoryPercent &&
        loadPerCore <= policy.highLoadPerCore * 0.75,
      score: resources.cpuPercent + resources.memoryPercent + loadPerCore * 20,
    };
  };

  const writePolicyPatch = (patch: Partial<TessEntityStoredState["policy"]>) =>
    update((state) => ({
      ...state,
      policy: { ...state.policy, ...patch },
    }));

  /** Automatic moves are deliberately one-sided: load may push Tess away, but never pull her mid-reply. */
  const automaticMoveIfNeeded = Effect.gen(function* () {
    const [state, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    const policy = state.policy;
    if (!policy.autoMoveEnabled) return;
    if (!localLeaseLive(state, nowMs)) return;
    if (state.pin.hostId !== null) return;
    const migration = latestMigration(state.migrations);
    if (migration !== null && !migrationTerminal(migration)) return;
    const replyActive =
      config.hasActiveReply === undefined
        ? false
        : yield* config.hasActiveReply.pipe(Effect.orElseSucceed(() => false));
    if (replyActive) return;
    const self = hostById(state.hosts, config.localHost.hostId);
    const resources = self?.resources ?? config.sampleResources?.() ?? null;
    if (resources === null) return;
    const pressure = resourcePressure(resources, policy);
    if (!pressure.high) {
      if (policy.overloadedSince !== null && pressure.released) {
        yield* writePolicyPatch({ overloadedSince: null });
      }
      return;
    }
    if (policy.overloadedSince === null) {
      yield* writePolicyPatch({ overloadedSince: iso(nowMs) });
      return;
    }
    const overloadMs = nowMs - millis(policy.overloadedSince);
    const requiredMs = policy.overloadedSamplesRequired * config.heartbeatIntervalMs;
    if (overloadMs < requiredMs) return;
    if (
      policy.lastAutomaticMoveAt !== null &&
      nowMs - millis(policy.lastAutomaticMoveAt) < policy.cooldownMs
    ) {
      return;
    }

    const candidates = state.hosts.filter((host) => {
      if (host.hostId === config.localHost.hostId || !host.reachable || !hostIsVoter(host))
        return false;
      if (host.autoMoveOptOut === true) return false;
      if (state.membership.voters.length > 0 && !state.membership.voters.includes(host.hostId)) {
        return false;
      }
      if (host.resources === null || host.resources === undefined) return false;
      return resourcePressure(host.resources, policy).released;
    });
    const target = candidates.sort((left, right) => {
      const leftScore = left.resources ? resourcePressure(left.resources, policy).score : 0;
      const rightScore = right.resources ? resourcePressure(right.resources, policy).score : 0;
      return leftScore - rightScore;
    })[0];
    if (target === undefined) return;
    yield* moveNow({
      targetHostId: target.hostId,
      reason: `Automatic move: ${config.localHost.hostId} stayed above the configured load watermark.`,
    }).pipe(
      Effect.tap(() =>
        writePolicyPatch({ lastAutomaticMoveAt: iso(nowMs), overloadedSince: null }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Tess automatic migration failed", {
          error: error.message,
          targetHostId: target.hostId,
        }),
      ),
    );
  }).pipe(Effect.withSpan("TessEntityService.automaticMoveIfNeeded"));

  const prepareLocalLease = Effect.gen(function* () {
    yield* renewLocalLeaseIfNeeded;
    const current = yield* read;
    const version = stateVersion(current);
    const resources = config.sampleResources?.() ?? null;
    const self = { ...localHost(current, version), lastSeenAt: yield* nowIso, resources };
    yield* update((state) => ({ ...state, hosts: upsertHost(state.hosts, self) }));
    return { current, self } as const;
  });

  const broadcastPeerHeartbeats = Effect.gen(function* () {
    const current = yield* read;
    const self = hostById(current.hosts, config.localHost.hostId) ?? {
      ...localHost(current, stateVersion(current)),
      lastSeenAt: yield* nowIso,
      resources: config.sampleResources?.() ?? null,
    };
    const heartbeat: TessEntityHeartbeat = {
      // Stamped at construction, just before the send loop, so renewal work cannot bias
      // the round-trip estimate.
      sentAtMs: yield* Clock.currentTimeMillis,
      host: self,
      lease: awaitingActivation(current) ? null : current.lease,
      pin: current.pin,
      migration: latestMigration(current.migrations),
      membership: current.membership,
      policy: current.policy,
    };
    const peers = current.hosts.filter((host) => host.hostId !== config.localHost.hostId);
    const noteReached = (hostId: string) =>
      Ref.update(heartbeatMissesRef, (misses) => {
        if (!misses.has(hostId)) return misses;
        const next = new Map(misses);
        next.delete(hostId);
        return next;
      });
    const noteMiss = (hostId: string) =>
      Ref.modify(heartbeatMissesRef, (misses) => {
        const count = (misses.get(hostId) ?? 0) + 1;
        const next = new Map(misses);
        next.set(hostId, count);
        return [count, next];
      });
    yield* Effect.forEach(
      peers,
      (host) =>
        transport.heartbeat(host, heartbeat).pipe(
          Effect.timeout(heartbeatBudget(host, config.leaseDurationMs)),
          Effect.tap((receipt) =>
            Effect.flatMap(Clock.currentTimeMillis, (receivedLocalMs) => {
              // NTP-style estimate: ((peerRecv - t0) + (peerSend - t1)) / 2, where the
              // responder's own processing time is subtracted so a slow handler cannot
              // bias the sample. Positive means the peer clock is ahead of ours.
              const peerSentAtMs = receipt.receivedAtMs + receipt.processingMs;
              const sample =
                (receipt.receivedAtMs - heartbeat.sentAtMs! + (peerSentAtMs - receivedLocalMs)) / 2;
              return Ref.update(clockOffsetsRef, (offsets) => {
                const previous = offsets.get(host.hostId)?.offsetMs ?? sample;
                const smoothed = previous + 0.35 * (sample - previous);
                const next = new Map(offsets);
                next.set(host.hostId, { offsetMs: smoothed, measuredAtMs: receivedLocalMs });
                return next;
              });
            }),
          ),
          Effect.tap(() =>
            noteReached(host.hostId).pipe(
              Effect.andThen(
                update((state) => ({
                  ...state,
                  hosts: upsertHost(state.hosts, {
                    ...host,
                    lastSeenAt: self.lastSeenAt,
                    reachable: true,
                  }),
                })),
              ),
            ),
          ),
          Effect.catch((error) => {
            const answered = isTransportError(error) && error.answered === true;
            if (answered) {
              // Independent linked hosts (separate voting groups) answer heartbeats with
              // peer_member_required; the older route surfaced that as this 500 message.
              const nonMember =
                error.detail === "peer_member_required" ||
                error.detail.includes("The heartbeat sender is not a voting member.");
              if (nonMember) {
                // The peer is live but must not receive or accept voting authority.
                return noteReached(host.hostId).pipe(
                  Effect.andThen(
                    update((state) => ({
                      ...state,
                      hosts: upsertHost(state.hosts, {
                        ...host,
                        lastSeenAt: self.lastSeenAt,
                        reachable: true,
                      }),
                    })),
                  ),
                );
              }
              const repair =
                error.detail === "peer_signature_required" &&
                config.onPeerSignatureRefused !== undefined
                  ? config.onPeerSignatureRefused(host).pipe(Effect.ignore)
                  : Effect.void;
              // An answer proves the URL lives, but a refusal is not a working
              // heartbeat: reachable only until the misses run out, so a peer
              // that keeps refusing (bad key, 401/403/5xx, undecodable) goes
              // unreachable instead of forever.
              return repair.pipe(
                Effect.andThen(noteMiss(host.hostId)),
                Effect.flatMap((misses) =>
                  update((state) => ({
                    ...state,
                    hosts: upsertHost(state.hosts, {
                      ...host,
                      lastSeenAt: self.lastSeenAt,
                      reachable: misses < HEARTBEAT_MISSES_BEFORE_UNREACHABLE,
                    }),
                  })),
                ),
              );
            }
            return noteMiss(host.hostId).pipe(
              Effect.flatMap((misses) =>
                update((state) => ({
                  ...state,
                  hosts: upsertHost(state.hosts, {
                    ...host,
                    reachable:
                      misses >= HEARTBEAT_MISSES_BEFORE_UNREACHABLE ? false : host.reachable,
                  }),
                })),
              ),
            );
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* publishStatus;
  });

  const heartbeatLease = prepareLocalLease.pipe(
    Effect.andThen(broadcastPeerHeartbeats),
    Effect.withSpan("TessEntityService.heartbeatLease"),
  );

  const heartbeatData = Effect.gen(function* () {
    yield* reconcileLease;
    yield* flushOfflineMerges();
    yield* replicateActiveState;
    yield* automaticMoveIfNeeded;
  }).pipe(
    Effect.tap(() => Ref.set(heartbeatErrorRef, null)),
    Effect.tapError((error) => Ref.set(heartbeatErrorRef, error.message)),
    Effect.ensuring(publishStatus.pipe(Effect.asVoid)),
    Effect.withSpan("TessEntityService.heartbeatData"),
  );

  const heartbeatNow = heartbeatLease.pipe(Effect.andThen(heartbeatData));

  const writeMembershipLocally = Effect.fn("TessEntityService.writeMembershipLocally")(function* (
    membership: TessEntityMembership,
  ) {
    let rejection: string | null = null;
    const next = store.update(fallback, (state) => {
      if (membership.epoch < state.membership.epoch) {
        rejection = `stale membership epoch ${membership.epoch}`;
        return state;
      }
      if (
        membership.epoch === state.membership.epoch &&
        (membership.voters.join("\u001f") !== state.membership.voters.join("\u001f") ||
          membership.updatedAt !== state.membership.updatedAt)
      ) {
        rejection = `conflicting membership epoch ${membership.epoch}`;
        return state;
      }
      return { ...state, membership };
    });
    if (rejection !== null) {
      return {
        accepted: false,
        highestEpoch: next.membership.epoch,
        reason: rejection,
      } satisfies TessEntityWriteMembershipResponse;
    }
    yield* publishStatus;
    return {
      accepted: true,
      highestEpoch: membership.epoch,
      reason: null,
    } satisfies TessEntityWriteMembershipResponse;
  });

  const writeMembershipEverywhere = Effect.fn("TessEntityService.writeMembershipEverywhere")(
    function* (membership: TessEntityMembership, targets: ReadonlyArray<TessEntityHost>) {
      const ordered = uniqueHosts([
        ...targets.filter((host) => host.hostId !== config.localHost.hostId),
        localHost(yield* read),
      ]);
      return yield* Effect.forEach(
        ordered,
        (host) =>
          host.hostId === config.localHost.hostId
            ? Effect.map(writeMembershipLocally(membership), (response) => ({
                hostId: host.hostId,
                accepted: response.accepted,
              }))
            : transport.writeMembership(host, membership).pipe(
                Effect.map((response) => ({ hostId: host.hostId, accepted: response.accepted })),
                Effect.orElseSucceed(() => ({ hostId: host.hostId, accepted: false })),
              ),
        { concurrency: 1 },
      );
    },
  );

  const setPolicy: TessEntityService["Service"]["setPolicy"] = Effect.fn(
    "TessEntityService.setPolicy",
  )(function* (input) {
    const current = yield* read;
    if (input.failoverHostId !== undefined && input.failoverHostId !== null) {
      const failoverHost =
        input.failoverHostId === config.localHost.hostId
          ? localHost(current)
          : hostById(current.hosts, input.failoverHostId);
      if (failoverHost === null) {
        return yield* entityError("host_unknown", `Host ${input.failoverHostId} is unknown.`, {
          hostId: input.failoverHostId,
        });
      }
      if (!hostIsVoter(failoverHost) || !tessEntityMachineReady(failoverHost.machineSetup)) {
        return yield* entityError(
          "host_not_ready",
          `Host ${input.failoverHostId} is not ready to hold Tess's failover copy.`,
          { hostId: input.failoverHostId },
        );
      }
    }
    yield* assertActive;
    const updatedAt = yield* nowIso;
    yield* update((state) => ({
      ...state,
      confirmedFailover:
        input.failoverHostId === undefined || input.failoverHostId === state.policy.failoverHostId
          ? state.confirmedFailover
          : null,
      policy: {
        ...state.policy,
        ...(input.failoverHostId !== undefined ? { failoverHostId: input.failoverHostId } : {}),
        ...(input.autoMoveEnabled !== undefined ? { autoMoveEnabled: input.autoMoveEnabled } : {}),
        ...(input.shutdownGuardEnabled !== undefined
          ? { shutdownGuardEnabled: input.shutdownGuardEnabled }
          : {}),
        revision: state.policy.revision + 1,
        updatedAt,
      },
    }));
    const status = yield* publishStatus;
    return {
      policy: status.policy ?? (yield* read).policy,
      status,
    } satisfies TessEntityPolicyResponse;
  });

  const setMembership: TessEntityService["Service"]["setMembership"] = Effect.fn(
    "TessEntityService.setMembership",
  )(function* (input) {
    const current = yield* read;
    const uniqueVoters = [...new Set(input.voters)];
    for (const hostId of uniqueVoters) {
      const host =
        hostId === config.localHost.hostId ? localHost(current) : hostById(current.hosts, hostId);
      if (host === null || !hostIsVoter(host)) {
        return yield* entityError(
          "capability_missing",
          `Host ${hostId} is unknown or is not an enrolled Tess voter.`,
          { hostId },
        );
      }
    }
    const updatedAt = yield* nowIso;
    const membership: TessEntityMembership = {
      epoch: current.membership.epoch + 1,
      voters: uniqueVoters,
      updatedAt,
      reason: input.reason ?? "Operator changed the Tess voter set.",
    };
    const oldVoterIds =
      current.membership.voters.length > 0
        ? current.membership.voters
        : eligibleVoters(current).map((host) => host.hostId);
    const targetIds = [...new Set([config.localHost.hostId, ...oldVoterIds, ...uniqueVoters])];
    const targets = targetIds.flatMap((hostId) => {
      if (hostId === config.localHost.hostId) return [localHost(current)];
      const host = hostById(current.hosts, hostId);
      return host === null ? [] : [host];
    });
    const results = yield* writeMembershipEverywhere(membership, targets);
    const accepted = new Set(
      results.filter((result) => result.accepted).map((result) => result.hostId),
    );
    const oldAccepted = oldVoterIds.filter((hostId) => accepted.has(hostId)).length;
    const newAccepted = uniqueVoters.filter((hostId) => accepted.has(hostId)).length;
    const oldQuorum = majorityOf(Math.max(oldVoterIds.length, 1));
    const newQuorum = majorityOf(Math.max(uniqueVoters.length, 1));
    if (oldAccepted < oldQuorum || newAccepted < newQuorum) {
      yield* update((state) =>
        state.membership.epoch === membership.epoch
          ? { ...state, membership: current.membership }
          : state,
      );
      return yield* entityError(
        "quorum_unavailable",
        `Membership epoch ${membership.epoch} reached ${oldAccepted}/${oldQuorum} old voters and ${newAccepted}/${newQuorum} new voters.`,
      );
    }
    const afterMembership = yield* read;
    const anchoredNowMs = yield* Clock.currentTimeMillis;
    if (
      afterMembership.lease !== null &&
      localLeaseLive(afterMembership, anchoredNowMs) &&
      !Ref.getUnsafe(fencedLocalGenerationsRef).has(afterMembership.lease.generation) &&
      uniqueVoters.includes(afterMembership.lease.hostId)
    ) {
      // Joining a new voter set merges clusters that may each have run alone. Reusing the old
      // generation cannot win that tie, so the active writer of the membership change proves
      // continuity with a fresh fencing generation instead of letting two single-host owners
      // ride out their old leases.
      const generation =
        Math.max(afterMembership.highestGeneration, afterMembership.lease.generation) + 1;
      const anchoredLease: TessEntityLease = {
        ...afterMembership.lease,
        generation,
        fencingToken: generation,
        stateVersion: stateVersion(afterMembership),
        acquiredAt: iso(anchoredNowMs),
        expiresAt: iso(anchoredNowMs + config.leaseDurationMs),
        voters: uniqueVoters,
        membershipEpoch: membership.epoch,
      };
      const leaseTargets = uniqueVoters.flatMap((hostId) => {
        if (hostId === config.localHost.hostId) return [localHost(afterMembership)];
        const host = hostById(afterMembership.hosts, hostId);
        return host === null ? [] : [host];
      });
      yield* writeLeaseEverywhere(anchoredLease, leaseTargets);
    }
    const status = yield* publishStatus;
    return { membership, status } satisfies TessEntityMembershipResponse;
  });

  const recoveryErrorDetails = (error: unknown) => {
    if (isTessEntityError(error)) return { code: error.code, message: error.message };
    if (isStateProviderError(error)) {
      return { code: "invalid_state", message: error.message };
    }
    return {
      code: "invalid_state",
      message: error instanceof Error ? error.message : String(error),
    };
  };

  const recoverNow = moveLock
    .withPermits(1)(
      Effect.gen(function* () {
        const [initial, initialNowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
        if (
          initial.lease !== null &&
          awaitingActivation(initial) &&
          millis(initial.lease.expiresAt) > initialNowMs
        ) {
          return yield* publishStatus;
        }
        if (localLeaseLive(initial, initialNowMs)) {
          yield* reconcileLease;
          const [afterReconcile, afterReconcileNowMs] = yield* Effect.all([
            read,
            Clock.currentTimeMillis,
          ]);
          if (
            !localLeaseLive(afterReconcile, afterReconcileNowMs) ||
            afterReconcile.lease === null ||
            (yield* Ref.get(fencedLocalGenerationsRef)).has(afterReconcile.lease.generation)
          ) {
            return yield* publishStatus;
          }
          if (yield* Ref.get(activationRepairNeededRef)) {
            yield* activateLocal(afterReconcile.lease.generation);
          }
          return yield* publishStatus;
        }
        // A host that may hold the lease alone has no quorum to absorb clock skew, so it
        // must wait the skew margin past the nominal expiry before taking over. Meanwhile
        // the holder fences itself the same margin early, closing the overlap window.
        const soloTakeover =
          initial.lease !== null && mayHoldLeaseAlone(initial, config.localHost.hostId);
        // The measured skew extends the takeover wait rather than refusing it: a dead peer
        // must always be taken over eventually. A measurement counts only if it was taken
        // within a few heartbeat intervals of the holder's last renewal; otherwise a
        // conservative fixed extra wait of one more margin applies.
        const measuredEntry =
          initial.lease !== null
            ? (yield* Ref.get(clockOffsetsRef)).get(initial.lease.hostId)
            : undefined;
        const freshSkewMs =
          initial.lease !== null &&
          measuredEntry !== undefined &&
          measuredEntry.measuredAtMs >=
            millis(initial.lease.expiresAt) -
              config.leaseDurationMs -
              measuredEntry.offsetMs -
              config.heartbeatIntervalMs * 5
            ? Math.abs(measuredEntry.offsetMs)
            : undefined;
        const takeoverExpiryMs =
          soloTakeover && initial.lease !== null
            ? millis(initial.lease.expiresAt) +
              leaseSkewMarginMs +
              (freshSkewMs ?? leaseSkewMarginMs)
            : initial.lease !== null
              ? millis(initial.lease.expiresAt)
              : 0;
        if (
          initial.lease !== null &&
          takeoverExpiryMs > initialNowMs &&
          initial.lease.hostId !== config.localHost.hostId
        ) {
          return yield* entityError("active_elsewhere", "The current Tess lease has not expired.", {
            hostId: initial.lease.hostId,
          });
        }
        if (initial.pin.hostId !== null && initial.pin.hostId !== config.localHost.hostId) {
          return yield* entityError("pinned", `Tess is pinned to ${initial.pin.hostId}.`, {
            hostId: initial.pin.hostId,
          });
        }
        const freshCutoff = initialNowMs - config.leaseDurationMs;
        const preferredFailoverId = initial.policy.failoverHostId;
        if (preferredFailoverId !== null && preferredFailoverId !== config.localHost.hostId) {
          const preferred = hostById(initial.hosts, preferredFailoverId);
          const preferredFresh =
            preferred !== null &&
            preferred.reachable &&
            preferred.lastSeenAt !== null &&
            millis(preferred.lastSeenAt) >= freshCutoff;
          if (preferredFresh) {
            // A named always-on box is the failover writer of first resort. Other standbys stay quiet
            // while it is fresh so simultaneous recovery loops cannot race ownership needlessly.
            return yield* publishStatus;
          }
        }
        const self = {
          ...localHost(initial),
          lastSeenAt: iso(initialNowMs),
          reachable: true,
        };
        const reachable = [
          self,
          ...initial.hosts.filter(
            (host) =>
              host.hostId !== config.localHost.hostId &&
              host.reachable &&
              host.lastSeenAt !== null &&
              millis(host.lastSeenAt) >= freshCutoff,
          ),
        ];
        const quorum = mayHoldLeaseAlone(initial, config.localHost.hostId)
          ? 1
          : quorumSizeFor(initial);
        const reachableVoters = reachable.filter((host) =>
          initial.membership.voters.includes(host.hostId),
        );
        if (reachableVoters.length < quorum) {
          return yield* entityError(
            "quorum_unavailable",
            `Only ${reachableVoters.length} reachable voters; ${quorum} are required before a standby may activate.`,
          );
        }

        let migration = yield* initializeMigration(
          self,
          "Automatic recovery after the active lease expired.",
          stateVersion(initial),
          initial.lease?.hostId ?? null,
        );
        const run = Effect.gen(function* () {
          const best = reachableVoters.reduce((winner, host) =>
            host.stateVersion > winner.stateVersion ? host : winner,
          );
          if (
            best.hostId !== config.localHost.hostId &&
            best.stateVersion > stateVersion(initial)
          ) {
            migration = yield* updateMigration(migration, "catching_up");
            const pack = yield* transport
              .changesSince(best, stateVersion(initial))
              .pipe(
                Effect.mapError((error) =>
                  entityError("host_unreachable", error.message, { hostId: best.hostId }),
                ),
              );
            yield* acceptSnapshot(pack.snapshot);
            yield* acceptChanges(pack.changes);
          }
          migration = yield* updateMigration(migration, "fencing");
          const refreshed = yield* read;
          const voters = chooseVoters(refreshed, [
            { ...self, stateVersion: stateVersion(refreshed) },
            ...reachableVoters.filter((host) => host.hostId !== config.localHost.hostId),
          ]);
          const lease = yield* acquireLease({
            hostId: config.localHost.hostId,
            stateVersion: stateVersion(refreshed),
            voters,
          });
          migration = yield* updateMigration(migration, "activating", {
            generation: lease.generation,
            targetVersion: stateVersion(refreshed),
          });
          yield* reconcileLease;
          yield* activateLocal(lease.generation);
          migration = yield* updateMigration(migration, "following");
          migration = yield* updateMigration(migration, "completed");
          return yield* publishStatus;
        });
        return yield* run.pipe(
          Effect.tapError((error) =>
            updateMigration(migration, "failed", { error: recoveryErrorDetails(error) }).pipe(
              Effect.ignore,
            ),
          ),
        );
      }),
    )
    .pipe(Effect.withSpan("TessEntityService.recoverNow"));

  return TessEntityService.of({
    getStatus: readStatus,
    listHosts: Effect.map(read, (state) => state.hosts),
    moveNow,
    setPin,
    setPolicy,
    setMembership,
    getLog: Effect.map(read, (state) => ({
      migrations: state.migrations,
      changes: state.changes.map((change) => ({
        sequence: change.sequence,
        generation: change.generation,
        hostId: change.hostId,
        createdAt: change.createdAt,
        kind: change.kind,
      })),
    })),
    publishLocalState: Effect.fn("TessEntityService.publishLocalState")(function* (input) {
      const portable = yield* provider.capture;
      const change = yield* appendLocalState(portable);
      if (input?.waitForReplication === true) {
        const current = yield* read;
        const targets = current.hosts.filter(
          (host) => host.hostId !== config.localHost.hostId && host.reachable,
        );
        yield* Effect.forEach(targets, (host) => sendReplicationTo(host, change.sequence), {
          concurrency: "unbounded",
          discard: true,
        });
      }
      return change;
    }),
    heartbeatNow,
    recoverNow,
    start: Effect.gen(function* () {
      const control = heartbeatLease;
      const syncData = heartbeatData.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Tess entity state heartbeat failed", { error: error.message }),
        ),
      );
      const repeat = (work: Effect.Effect<void>) =>
        Effect.forever(
          Effect.sleep(Duration.millis(config.heartbeatIntervalMs)).pipe(Effect.andThen(work)),
        ).pipe(Effect.forkScoped);
      const data = recoverNow.pipe(Effect.ignore, Effect.andThen(syncData));
      if ((yield* ServerActivation) === undefined) {
        yield* control;
        yield* repeat(control);
        yield* recoverNow.pipe(Effect.ignore);
        yield* syncData;
        yield* repeat(data);
        return;
      }
      // Keep local lease fencing, recovery, and scoped renewal/fencing on the readiness path.
      // Remote peer heartbeat fanout and snapshot uploads wait for activation so unreachable peers
      // cannot stall local startup, while a single control loop transitions cleanly once activated.
      const activatedRef = yield* Ref.make(false);
      const leaseControl = Effect.flatMap(Ref.get(activatedRef), (activated) =>
        activated ? control : prepareLocalLease.pipe(Effect.asVoid),
      );
      yield* prepareLocalLease;
      yield* recoverNow.pipe(Effect.ignore);
      yield* repeat(leaseControl);
      yield* forkParked(
        Effect.gen(function* () {
          yield* broadcastPeerHeartbeats;
          yield* Ref.set(activatedRef, true);
          yield* recoverNow.pipe(Effect.ignore);
          yield* syncData;
          yield* repeat(data);
        }),
      );
    }),
    registerHost: Effect.fn("TessEntityService.registerHost")(function* (host) {
      yield* update((state) => ({
        ...state,
        hosts: upsertHost(state.hosts, withKnownHostMetadata(state.hosts, host)),
      }));
      yield* publishStatus;
    }),
    peerHeartbeat: Effect.fn("TessEntityService.peerHeartbeat")(function* (heartbeat, sender) {
      const receivedAtMs = yield* Clock.currentTimeMillis;
      const current = yield* read;
      if (
        sender !== undefined &&
        (heartbeat.host.hostId !== sender || !current.membership.voters.includes(sender))
      ) {
        return yield* entityError("invalid_state", "The heartbeat sender is not a voting member.");
      }
      const carriesAuthority = sender === undefined || current.lease?.hostId === sender;
      yield* update((state) => {
        const existingMigration =
          heartbeat.migration === null
            ? undefined
            : state.migrations.find(
                (migration) => migration.migrationId === heartbeat.migration?.migrationId,
              );
        const policy =
          carriesAuthority &&
          heartbeat.policy !== undefined &&
          heartbeat.policy.revision > state.policy.revision
            ? heartbeat.policy
            : state.policy;
        const matchingPolicy =
          heartbeat.policy?.revision === policy.revision &&
          heartbeat.policy.failoverHostId === policy.failoverHostId;
        const matchingMembership =
          heartbeat.membership?.epoch === state.membership.epoch &&
          heartbeat.membership.voters.length === 2 &&
          state.membership.voters.length === 2 &&
          heartbeat.membership.voters.includes(heartbeat.host.hostId) &&
          state.membership.voters.every((hostId) => heartbeat.membership?.voters.includes(hostId));
        const confirmedFailover =
          matchingPolicy &&
          matchingMembership &&
          policy.failoverHostId !== null &&
          state.membership.voters.includes(policy.failoverHostId)
            ? { hostId: policy.failoverHostId, epoch: state.membership.epoch }
            : policy.failoverHostId === state.policy.failoverHostId
              ? state.confirmedFailover
              : null;
        const acceptMigration =
          heartbeat.migration !== null &&
          (existingMigration === undefined ||
            ((!migrationTerminal(existingMigration) || migrationTerminal(heartbeat.migration)) &&
              millis(heartbeat.migration.updatedAt) >= millis(existingMigration.updatedAt)));
        return {
          ...state,
          pin:
            carriesAuthority && heartbeat.pin.revision > state.pin.revision
              ? heartbeat.pin
              : state.pin,
          membership:
            carriesAuthority &&
            heartbeat.membership !== undefined &&
            heartbeat.membership.epoch > state.membership.epoch
              ? heartbeat.membership
              : state.membership,
          policy,
          confirmedFailover,
          migrations:
            carriesAuthority && heartbeat.migration !== null && acceptMigration
              ? upsertMigration(state.migrations, heartbeat.migration)
              : state.migrations,
          hosts: upsertHost(
            state.hosts,
            withKnownHostMetadata(state.hosts, { ...heartbeat.host, reachable: true }),
          ),
        };
      });
      if (heartbeat.lease !== null && (sender === undefined || heartbeat.lease.hostId === sender)) {
        const current = yield* read;
        if (heartbeat.lease.generation >= current.highestGeneration) {
          const accepted = yield* writeLeaseLocally(heartbeat.lease, sender);
          if (
            accepted.accepted &&
            current.lease?.hostId === config.localHost.hostId &&
            heartbeat.lease.hostId !== config.localHost.hostId
          ) {
            yield* provider.deactivate.pipe(Effect.ignore);
          }
        }
      }
      yield* publishStatus;
      const respondedAtMs = yield* Clock.currentTimeMillis;
      // The sender subtracts this processing time so queueing inside the handler cannot
      // bias the clock-offset estimate.
      return { receivedAtMs, processingMs: Math.max(0, respondedAtMs - receivedAtMs) };
    }),
    peerInstallSnapshot: Effect.fn("TessEntityService.peerInstallSnapshot")(function* (snapshot) {
      yield* acceptSnapshot(snapshot);
    }),
    peerAppendChanges: Effect.fn("TessEntityService.peerAppendChanges")(
      function* (changes, sender) {
        yield* acceptChanges(changes, sender);
      },
    ),
    exportOfflineMergeConflict: (id) =>
      provider.readOfflineMergeConflict(id).pipe(
        Effect.map((contentJson) => (contentJson === null ? null : { contentJson })),
        Effect.mapError((error) =>
          entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
        ),
      ),
    peerChangesSince: replicationPack,
    peerMergeOfflineChanges: applyOfflineMergeBatch,
    peerWriteLease: Effect.fn("TessEntityService.peerWriteLease")(function* (lease, sender) {
      const previous = yield* read;
      const vote = yield* writeLeaseLocally(lease, sender, true);
      if (
        vote.accepted &&
        previous.lease?.hostId === config.localHost.hostId &&
        lease.hostId !== config.localHost.hostId
      ) {
        yield* provider.deactivate.pipe(Effect.ignore);
      }
      return vote;
    }),
    peerWritePin: writePinLocally,
    peerWriteMembership: writeMembershipLocally,
    peerActivate: Effect.fn("TessEntityService.peerActivate")(function* (request, sender) {
      yield* reconcileLease;
      const current = yield* read;
      if (
        current.lease?.hostId !== config.localHost.hostId ||
        current.lease.hostId !== request.lease.hostId ||
        current.lease.generation !== request.lease.generation ||
        current.highestGeneration !== request.lease.generation ||
        current.lease.stateVersion !== request.expectedStateVersion ||
        (yield* Ref.get(fencedLocalGenerationsRef)).has(request.lease.generation) ||
        millis(current.lease.expiresAt) - leaseSkewMarginMs <= (yield* Clock.currentTimeMillis)
      ) {
        return yield* entityError("stale_generation", "The activation lease is not current.");
      }
      if (!awaitingActivation(current)) return;
      if (sender !== undefined && current.pendingActivation?.sourceHostId !== sender) {
        return yield* entityError("invalid_state", "Only the move source may activate the lease.");
      }
      if (stateVersion(current) !== request.expectedStateVersion) {
        return yield* entityError(
          "replication_lagged",
          `This host has version ${stateVersion(current)}, not required version ${request.expectedStateVersion}.`,
        );
      }
      const migration = request.migration;
      if (
        migration !== undefined &&
        (migration.migrationId !== request.migrationId ||
          migration.phase !== "activating" ||
          migration.generation !== request.lease.generation ||
          migration.sourceHostId !== current.pendingActivation?.sourceHostId ||
          migration.targetHostId !== config.localHost.hostId ||
          migration.sourceVersion !== request.expectedStateVersion)
      ) {
        return yield* entityError("invalid_state", "The migration does not match the activation.");
      }
      yield* activateLocal(request.lease.generation);
      const completedAt = yield* nowIso;
      const completed =
        migration === undefined
          ? null
          : { ...migration, phase: "completed" as const, updatedAt: completedAt, completedAt };
      const updated = yield* update((state) =>
        state.pendingActivation?.generation === request.lease.generation
          ? {
              ...state,
              pendingActivation: null,
              migrations:
                completed === null
                  ? state.migrations
                  : upsertMigration(state.migrations, completed),
            }
          : state,
      );
      if (completed !== null && updated.migrations.includes(completed)) {
        yield* publishMigration(completed);
      }
      yield* publishStatus;
    }),
    peerDeactivate: Effect.fn("TessEntityService.peerDeactivate")(function* (request) {
      const current = yield* read;
      if (request.generation < current.highestGeneration) return;
      yield* provider.deactivate;
      yield* publishStatus;
    }),
    peerPrepareSecretHandoff: Effect.fn("TessEntityService.prepareSecretHandoff")(
      function* (sender) {
        const nowMs = yield* Clock.currentTimeMillis;
        for (const [handoffId, receiver] of secretHandoffReceivers) {
          if (receiver.expiresAtMs <= nowMs) secretHandoffReceivers.delete(handoffId);
        }
        if (secretHandoffReceivers.size >= 64) {
          return yield* entityError("invalid_state", "Too many pending connector-secret handoffs.");
        }
        const pair = NodeCrypto.generateKeyPairSync("x25519");
        const handoffId = NodeCrypto.randomUUID();
        secretHandoffReceivers.set(handoffId, {
          privateKey: pair.privateKey,
          ...(sender === undefined ? {} : { sender }),
          expiresAtMs: nowMs + 120_000,
        });
        return {
          handoffId,
          publicKey: pair.publicKey.export({ format: "jwk" }) as TessEntitySecretHandoffPublicKey,
        };
      },
    ),
    peerReceiveSecretHandoff: Effect.fn("TessEntityService.peerReceiveSecretHandoff")(
      function* (request, sender) {
        const receiver = secretHandoffReceivers.get(request.handoffId);
        if (
          receiver === undefined ||
          receiver.sender !== sender ||
          receiver.expiresAtMs <= (yield* Clock.currentTimeMillis)
        ) {
          return yield* entityError(
            "invalid_state",
            "The connector-secret handoff receiver is unknown or expired.",
          );
        }
        // Validate against this host's own current membership (the peer route already requires
        // the sender to be the active voter): a move lands only on an approved voter, or any host
        // before membership exists; routine sync lands only on the selected failover target -
        // the configured failover host, or the other voter of a two-voter cluster.
        const receiverState = yield* read;
        const self = config.localHost.hostId;
        const voters = receiverState.membership.voters;
        const failoverHostId = receiverState.policy.failoverHostId;
        const accepted =
          request.purpose === "move"
            ? voters.length === 0 || voters.includes(self)
            : voters.includes(self) &&
              (failoverHostId === self || (failoverHostId === null && voters.length === 2));
        if (!accepted) {
          secretHandoffReceivers.delete(request.handoffId);
          return yield* entityError(
            "invalid_state",
            "This host is not the selected target for connector secrets.",
          );
        }
        secretHandoffReceivers.delete(request.handoffId);
        const secrets = yield* Effect.try({
          try: () => decryptConnectorSecrets(request, receiver.privateKey),
          catch: (cause) =>
            entityError(
              "invalid_state",
              `The encrypted connector-secret handoff could not be opened: ${String(cause)}`,
            ),
        });
        yield* provider.importConnectorSecrets(secrets);
      },
    ),
    events: Stream.fromPubSub(pubsub),
  });
});

export const layerWithConfig = (config: TessEntityServiceConfig) =>
  Layer.effect(TessEntityService, make(config));
