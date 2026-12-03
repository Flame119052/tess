// @effect-diagnostics effectFnOpportunity:off -- the migration state machine closes over one scoped store/transport pair.
import {
  defaultTessEntityMigrationPolicy,
  emptyTessEntityPortableState,
  type TessEntityActivateRequest,
  type TessEntityChange,
  type TessEntityClientFollow,
  type TessEntityDeactivateRequest,
  TessEntityErrorCode,
  type TessEntityEvent,
  type TessEntityHeartbeat,
  type TessEntityHost,
  type TessEntityLease,
  type TessEntityMoveRequest,
  type TessEntityMoveResponse,
  type TessEntityPin,
  type TessEntityPinRequest,
  type TessEntityPinResponse,
  TessEntityPortableState,
  type TessEntitySnapshot,
  type TessEntityStatus,
  type TessEntityWriteLeaseResponse,
  type TessEntityWritePinResponse,
  type TessMigrationPhase,
  type TessMigrationRecord,
} from "@t3tools/contracts";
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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
import { TessEntityTransport } from "./TessEntityTransport.ts";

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
    readonly restore: (
      state: TessEntityPortableState,
    ) => Effect.Effect<void, TessEntityStateProviderError>;
    readonly quiesce: Effect.Effect<void, TessEntityStateProviderError>;
    readonly activate: Effect.Effect<void, TessEntityStateProviderError>;
    readonly deactivate: Effect.Effect<void, TessEntityStateProviderError>;
  }
>()("t3/tess/entity/TessEntityService/TessEntityStateProvider") {}

export const layerEmptyStateProvider = Layer.succeed(
  TessEntityStateProvider,
  TessEntityStateProvider.of({
    capture: Effect.succeed(emptyTessEntityPortableState),
    restore: () => Effect.void,
    quiesce: Effect.void,
    activate: Effect.void,
    deactivate: Effect.void,
  }),
);

export interface TessEntityServiceConfig {
  readonly stateDir: string;
  readonly localHost: Omit<TessEntityHost, "lastSeenAt" | "stateVersion" | "reachable">;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  /** The fixed ownership group size. Three machines need two votes; two machines cannot crash-fail over. */
  readonly clusterSize: number;
}

const entityError = (
  code: TessEntityErrorCode,
  detail: string,
  extra?: { readonly hostId?: string; readonly migrationId?: string },
) => new TessEntityError({ code, detail, ...extra });

const encodePortableState = Schema.encodeSync(Schema.fromJsonString(TessEntityPortableState));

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

const snapshotFromChange = (
  change: TessEntityChange,
  sourceHostId: string,
): TessEntitySnapshot => ({
  sequence: change.sequence,
  generation: change.generation,
  createdAt: change.createdAt,
  sourceHostId,
  state: change.state,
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
    ) => Effect.Effect<void, TessEntityError>;
    readonly peerInstallSnapshot: (
      snapshot: TessEntitySnapshot,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerAppendChanges: (
      changes: ReadonlyArray<TessEntityChange>,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerChangesSince: (
      sequence: number,
    ) => Effect.Effect<
      { readonly snapshot: TessEntitySnapshot; readonly changes: ReadonlyArray<TessEntityChange> },
      TessEntityError
    >;
    readonly peerWriteLease: (
      lease: TessEntityLease,
    ) => Effect.Effect<TessEntityWriteLeaseResponse, TessEntityError>;
    readonly peerWritePin: (
      pin: TessEntityPin,
    ) => Effect.Effect<TessEntityWritePinResponse, TessEntityError>;
    readonly peerActivate: (
      request: TessEntityActivateRequest,
    ) => Effect.Effect<void, TessEntityError | TessEntityStateProviderError>;
    readonly peerDeactivate: (
      request: TessEntityDeactivateRequest,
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
  if (!store.read(fallback).hosts.some((host) => host.hostId === config.localHost.hostId)) {
    store.write({
      ...store.read(fallback),
      hosts: upsertHost(store.read(fallback).hosts, {
        ...config.localHost,
        lastSeenAt: iso(startMs),
        stateVersion: 0,
        reachable: true,
      }),
    });
  }

  const initialStored = store.read(fallback);
  const latestStoredChange = initialStored.changes[initialStored.changes.length - 1];
  if (latestStoredChange !== undefined) {
    yield* provider.restore(latestStoredChange.state);
  }

  const pubsub = yield* PubSub.unbounded<TessEntityEvent>();
  const moveLock = yield* Semaphore.make(1);
  const replicationFingerprintRef = yield* Ref.make<string | null>(
    latestStoredChange === undefined ? null : encodePortableState(latestStoredChange.state),
  );
  const fencedLocalGenerationsRef = yield* Ref.make(new Set<number>());
  const activationRepairNeededRef = yield* Ref.make(true);

  const read = Effect.sync(() => store.read(fallback));
  const write = (state: TessEntityStoredState) => Effect.sync(() => store.write(state));
  const nowIso = Effect.map(Clock.currentTimeMillis, iso);

  const localHost = (
    state: TessEntityStoredState,
    version = stateVersion(state),
  ): TessEntityHost => ({
    ...config.localHost,
    lastSeenAt: null,
    stateVersion: version,
    reachable: true,
  });

  const followFor = (state: TessEntityStoredState): TessEntityClientFollow => {
    const activeHost = state.lease === null ? null : hostById(state.hosts, state.lease.hostId);
    return {
      activeHostId: state.lease?.hostId ?? null,
      urls: activeHost?.urls ?? [],
      generation: state.lease?.generation ?? null,
    };
  };

  const statusFrom = (state: TessEntityStoredState, nowMs: number): TessEntityStatus => {
    const leaseLive =
      state.lease !== null &&
      millis(state.lease.expiresAt) > nowMs &&
      state.lease.hostId.length > 0;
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
      policy: defaultTessEntityMigrationPolicy,
    };
  };

  const publishStatus = Effect.gen(function* () {
    const [state, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    const status = statusFrom(state, nowMs);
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
    yield* write(
      store.update(fallback, (state) => ({
        ...state,
        migrations: upsertMigration(state.migrations, next),
      })),
    );
    yield* publishMigration(next);
    yield* publishStatus;
    return next;
  });

  const localLeaseLive = (state: TessEntityStoredState, nowMs: number) =>
    state.lease !== null &&
    state.lease.hostId === config.localHost.hostId &&
    millis(state.lease.expiresAt) > nowMs;

  const assertActive = Effect.gen(function* () {
    const [state, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (!localLeaseLive(state, nowMs)) {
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

  const restoreLatestState = (state: TessEntityPortableState) => provider.restore(state);

  const acceptChange = Effect.fn("TessEntityService.acceptChange")(function* (
    change: TessEntityChange,
  ) {
    const current = yield* read;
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
    if (
      existing !== undefined &&
      existing.generation === change.generation &&
      encodePortableState(existing.state) !== encodePortableState(change.state)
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
    if (change.sequence >= headSequence) {
      yield* restoreLatestState(change.state);
    }
    const next = store.update(fallback, (state) => ({
      ...state,
      changes: appendChange(
        state.changes.filter(
          (candidate) =>
            candidate.sequence < change.sequence || candidate.generation >= change.generation,
        ),
        change,
      ),
    }));
    yield* write(next);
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
  ) {
    const ordered = [...changes].sort((left, right) => left.sequence - right.sequence);
    for (const change of ordered) {
      yield* acceptChange(change);
    }
    yield* publishStatus;
  });

  const replicationPack = Effect.fn("TessEntityService.replicationPack")(function* (
    sequence: number,
  ) {
    const state = yield* read;
    const changes = state.changes.filter((change) => change.sequence > sequence);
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

  const sendReplicationTo = Effect.fn("TessEntityService.sendReplicationTo")(function* (
    target: TessEntityHost,
    throughSequence?: number,
  ) {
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
        .appendChanges(target, stream)
        .pipe(
          Effect.mapError((error) =>
            entityError("host_unreachable", error.message, { hostId: target.hostId }),
          ),
        );
    }
    const last = wanted[wanted.length - 1];
    if (last === undefined) return target.stateVersion;
    const reached = last.sequence;
    yield* write(
      store.update(fallback, (current) => ({
        ...current,
        hosts: upsertHost(current.hosts, { ...target, stateVersion: reached, reachable: true }),
      })),
    );
    return reached;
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
    const next = store.update(fallback, (stored) => ({
      ...stored,
      changes: appendChange(stored.changes, change),
      highestGeneration: Math.max(stored.highestGeneration, change.generation),
    }));
    yield* write(next);
    yield* Ref.set(replicationFingerprintRef, encodePortableState(state));
    yield* publishStatus;
    return change;
  });

  const writeLeaseEverywhere = Effect.fn("TessEntityService.writeLeaseEverywhere")(function* (
    lease: TessEntityLease,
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
              const accepted = yield* writeLeaseLocally(lease);
              return accepted.accepted;
            })
          : transport.writeLease(host, lease).pipe(
              Effect.map((response) => response.accepted),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 1 },
    );
    return results.filter(Boolean).length;
  });

  const rollbackDivergentChanges = Effect.fn("TessEntityService.rollbackDivergentChanges")(
    function* (lease: TessEntityLease) {
      const current = yield* read;
      const retained = current.changes.filter(
        (change) => change.generation >= lease.generation || change.sequence <= lease.stateVersion,
      );
      if (retained.length === current.changes.length) return;
      const base = [...retained]
        .filter(
          (change) => change.generation < lease.generation && change.sequence <= lease.stateVersion,
        )
        .sort((left, right) => right.sequence - left.sequence)[0];
      yield* provider
        .restore(base?.state ?? emptyTessEntityPortableState)
        .pipe(
          Effect.mapError((error) =>
            entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
          ),
        );
      yield* write(store.update(fallback, (state) => ({ ...state, changes: retained })));
      yield* PubSub.publish(pubsub, {
        type: "replication",
        hostId: config.localHost.hostId,
        sequence: lease.stateVersion,
      }).pipe(Effect.ignore);
    },
  );

  const writeLeaseLocally = Effect.fn("TessEntityService.writeLeaseLocally")(function* (
    lease: TessEntityLease,
  ) {
    const before = yield* read;
    let rejection: string | null = null;
    const next = store.update(fallback, (state) => {
      if (state.pin.hostId !== null && state.pin.hostId !== lease.hostId) {
        rejection = `pinned to ${state.pin.hostId}`;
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
      return {
        ...state,
        lease,
        highestGeneration: lease.generation,
        generationCuts: recordGenerationCut(state.generationCuts, lease),
      };
    });
    yield* write(next);
    if (rejection !== null) {
      return {
        accepted: false,
        highestGeneration: next.highestGeneration,
        reason: rejection,
      } satisfies TessEntityWriteLeaseResponse;
    }
    if (lease.generation > before.highestGeneration) {
      yield* rollbackDivergentChanges(lease);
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
    yield* write(next);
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
    write(
      store.update(fallback, (state) => {
        if (state.pin.revision !== pin.revision) return state;
        return { ...state, pin: previousPin };
      }),
    );

  const rollbackUnquorumedLease = (lease: TessEntityLease, previousLease: TessEntityLease | null) =>
    write(
      store.update(fallback, (state) => {
        if (state.lease?.generation !== lease.generation || state.lease.hostId !== lease.hostId) {
          return state;
        }
        // The generation stays fenced even when the lease did not earn its quorum. Only the
        // ownership claim rolls back; a newer generation never returns to circulation.
        return { ...state, lease: previousLease };
      }),
    );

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
    };
    const accepted = yield* writeLeaseEverywhere(lease, input.voters);
    const quorum = majorityOf(config.clusterSize);
    if (accepted < quorum) {
      yield* rollbackUnquorumedLease(lease, current.lease);
      return yield* entityError(
        "quorum_unavailable",
        `Only ${accepted} of ${quorum} required lease voters accepted generation ${generation}.`,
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
    yield* write(
      store.update(fallback, (state) => ({
        ...state,
        migrations: upsertMigration(state.migrations, migration),
      })),
    );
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
          const target = hostById(initial.hosts, input.targetHostId);
          if (target === null) {
            return yield* entityError("host_unknown", "The target host is not registered.", {
              hostId: input.targetHostId,
            });
          }
          if (initial.pin.hostId !== null && initial.pin.hostId !== target.hostId) {
            return yield* entityError(
              "pinned",
              `Tess is pinned to ${initial.pin.hostId}; unpin her or choose that host.`,
              { hostId: initial.pin.hostId },
            );
          }
          const inFlight = initial.migrations.find((migration) => !migrationTerminal(migration));
          if (inFlight !== undefined) {
            return yield* entityError(
              "migration_in_progress",
              `Migration ${inFlight.migrationId} is already ${inFlight.phase}.`,
              { migrationId: inFlight.migrationId },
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
            migration = yield* updateMigration(migration, "fencing", {
              targetVersion: reached,
            });
            const current = yield* read;
            const additional = current.hosts.filter(
              (host) =>
                host.hostId !== config.localHost.hostId &&
                host.hostId !== target.hostId &&
                host.reachable,
            );
            const local = localHost(current, finalChange.sequence);
            const voters = [local, target, ...additional].slice(
              0,
              Math.max(majorityOf(config.clusterSize), 1),
            );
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
            yield* write(store.update(fallback, (state) => ({ ...state, lease })));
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
      const quorum = majorityOf(config.clusterSize);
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
  ) {
    const fenced = yield* Ref.get(fencedLocalGenerationsRef);
    if (fenced.has(generation)) return;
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
    yield* Ref.update(fencedLocalGenerationsRef, (current) => new Set(current).add(generation));
  });

  const renewLocalLeaseIfNeeded = Effect.gen(function* () {
    const initial = yield* read;
    const nowMs = yield* Clock.currentTimeMillis;
    if (!localLeaseLive(initial, nowMs) || initial.lease === null) return initial;
    const remainingMs = millis(initial.lease.expiresAt) - nowMs;
    if (remainingMs > config.leaseDurationMs / 2) return initial;
    const version = stateVersion(initial);
    const self = localHost(initial, version);
    const namedVoters = initial.lease.voters.flatMap((hostId) => {
      if (hostId === config.localHost.hostId) return [self];
      const host = hostById(initial.hosts, hostId);
      return host === null ? [] : [host];
    });
    const voters = (
      namedVoters.some((host) => host.hostId === config.localHost.hostId)
        ? namedVoters
        : [self, ...namedVoters]
    ).slice(0, Math.max(majorityOf(config.clusterSize), 1));
    if (voters.length === 0) return initial;
    const renewed: TessEntityLease = {
      ...initial.lease,
      expiresAt: iso(nowMs + config.leaseDurationMs),
      voters: voters.map((host) => host.hostId),
    };
    const accepted = yield* writeLeaseEverywhere(renewed, voters);
    if (accepted < majorityOf(config.clusterSize)) {
      yield* rollbackUnquorumedLease(renewed, initial.lease);
      yield* fenceLocalRuntime(renewed.generation);
      return yield* read;
    }
    return yield* read;
  });

  const replicateActiveState = Effect.gen(function* () {
    const [current, nowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (!localLeaseLive(current, nowMs)) return;
    const portable = yield* provider.capture.pipe(
      Effect.mapError((error) =>
        entityError("invalid_state", error.message, { hostId: config.localHost.hostId }),
      ),
    );
    const fingerprint = encodePortableState(portable);
    const changed = (yield* Ref.get(replicationFingerprintRef)) !== fingerprint;
    const change = changed ? yield* appendLocalState(portable) : null;
    const refreshed = yield* read;
    const targets = refreshed.hosts.filter(
      (host) => host.hostId !== config.localHost.hostId && host.reachable,
    );
    yield* Effect.forEach(
      targets,
      (host) =>
        sendReplicationTo(host, change?.sequence).pipe(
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

  const heartbeatNow = Effect.gen(function* () {
    const [beforeHeartbeat, heartbeatNowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (
      beforeHeartbeat.lease !== null &&
      beforeHeartbeat.lease.hostId === config.localHost.hostId &&
      !localLeaseLive(beforeHeartbeat, heartbeatNowMs)
    ) {
      yield* fenceLocalRuntime(beforeHeartbeat.lease.generation);
    }
    yield* replicateActiveState.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Tess entity replication capture failed", { error: error.message }),
      ),
    );
    const current = yield* renewLocalLeaseIfNeeded;
    const version = stateVersion(current);
    const self = { ...localHost(current, version), lastSeenAt: yield* nowIso };
    yield* write(
      store.update(fallback, (state) => ({ ...state, hosts: upsertHost(state.hosts, self) })),
    );
    const heartbeat: TessEntityHeartbeat = {
      host: self,
      lease: current.lease,
      pin: current.pin,
      migration: latestMigration(current.migrations),
    };
    const peers = current.hosts.filter((host) => host.hostId !== config.localHost.hostId);
    yield* Effect.forEach(
      peers,
      (host) =>
        transport.heartbeat(host, heartbeat).pipe(
          Effect.tap(() =>
            write(
              store.update(fallback, (state) => ({
                ...state,
                hosts: upsertHost(state.hosts, { ...host, reachable: true }),
              })),
            ),
          ),
          Effect.catch(() =>
            write(
              store.update(fallback, (state) => ({
                ...state,
                hosts: upsertHost(state.hosts, { ...host, reachable: false }),
              })),
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* publishStatus;
  }).pipe(Effect.withSpan("TessEntityService.heartbeatNow"));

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

  const recoverNow = Effect.gen(function* () {
    const [initial, initialNowMs] = yield* Effect.all([read, Clock.currentTimeMillis]);
    if (localLeaseLive(initial, initialNowMs)) {
      if (yield* Ref.get(activationRepairNeededRef)) {
        yield* provider.activate;
        yield* Ref.set(activationRepairNeededRef, false);
      }
      return yield* publishStatus;
    }
    if (
      initial.lease !== null &&
      millis(initial.lease.expiresAt) > initialNowMs &&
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
    const quorum = majorityOf(config.clusterSize);
    if (reachable.length < quorum) {
      return yield* entityError(
        "quorum_unavailable",
        `Only ${reachable.length} reachable hosts; ${quorum} are required before a standby may activate.`,
      );
    }

    let migration = yield* initializeMigration(
      self,
      "Automatic recovery after the active lease expired.",
      stateVersion(initial),
      initial.lease?.hostId ?? null,
    );
    const run = Effect.gen(function* () {
      const best = reachable.reduce((winner, host) =>
        host.stateVersion > winner.stateVersion ? host : winner,
      );
      if (best.hostId !== config.localHost.hostId && best.stateVersion > stateVersion(initial)) {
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
      const voters = [
        { ...self, stateVersion: stateVersion(refreshed) },
        ...reachable.filter((host) => host.hostId !== config.localHost.hostId),
      ].slice(0, quorum);
      const lease = yield* acquireLease({
        hostId: config.localHost.hostId,
        stateVersion: stateVersion(refreshed),
        voters,
      });
      migration = yield* updateMigration(migration, "activating", {
        generation: lease.generation,
        targetVersion: stateVersion(refreshed),
      });
      yield* provider.activate;
      yield* Ref.set(activationRepairNeededRef, false);
      yield* write(store.update(fallback, (state) => ({ ...state, lease })));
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
  }).pipe(Effect.withSpan("TessEntityService.recoverNow"));

  return TessEntityService.of({
    getStatus: publishStatus,
    listHosts: Effect.map(read, (state) => state.hosts),
    moveNow,
    setPin,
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
      const heartbeatAndRecover = heartbeatNow.pipe(Effect.andThen(recoverNow.pipe(Effect.ignore)));
      yield* heartbeatAndRecover;
      yield* Effect.forever(
        Effect.sleep(Duration.millis(config.heartbeatIntervalMs)).pipe(
          Effect.andThen(heartbeatAndRecover),
        ),
      ).pipe(Effect.forkScoped);
    }),
    registerHost: Effect.fn("TessEntityService.registerHost")(function* (host) {
      yield* write(
        store.update(fallback, (state) => ({ ...state, hosts: upsertHost(state.hosts, host) })),
      );
      yield* publishStatus;
    }),
    peerHeartbeat: Effect.fn("TessEntityService.peerHeartbeat")(function* (heartbeat) {
      yield* write(
        store.update(fallback, (state) => {
          const existingMigration =
            heartbeat.migration === null
              ? undefined
              : state.migrations.find(
                  (migration) => migration.migrationId === heartbeat.migration?.migrationId,
                );
          const acceptMigration =
            heartbeat.migration !== null &&
            (existingMigration === undefined ||
              millis(heartbeat.migration.updatedAt) >= millis(existingMigration.updatedAt));
          return {
            ...state,
            pin: heartbeat.pin.revision > state.pin.revision ? heartbeat.pin : state.pin,
            migrations:
              heartbeat.migration !== null && acceptMigration
                ? upsertMigration(state.migrations, heartbeat.migration)
                : state.migrations,
            hosts: upsertHost(state.hosts, { ...heartbeat.host, reachable: true }),
          };
        }),
      );
      if (heartbeat.lease !== null) {
        const current = yield* read;
        if (heartbeat.lease.generation >= current.highestGeneration) {
          const accepted = yield* writeLeaseLocally(heartbeat.lease);
          if (accepted.accepted && heartbeat.lease.hostId !== config.localHost.hostId) {
            yield* fenceLocalRuntime(heartbeat.lease.generation);
          }
        }
      }
      yield* publishStatus;
    }),
    peerInstallSnapshot: (snapshot) => acceptSnapshot(snapshot),
    peerAppendChanges: acceptChanges,
    peerChangesSince: replicationPack,
    peerWriteLease: writeLeaseLocally,
    peerWritePin: writePinLocally,
    peerActivate: Effect.fn("TessEntityService.peerActivate")(function* (request) {
      const current = yield* read;
      if (request.lease.generation < current.highestGeneration) {
        return yield* entityError("stale_generation", "The activation lease is stale.");
      }
      if (stateVersion(current) !== request.expectedStateVersion) {
        return yield* entityError(
          "replication_lagged",
          `This host has version ${stateVersion(current)}, not required version ${request.expectedStateVersion}.`,
        );
      }
      const accepted = yield* writeLeaseLocally(request.lease);
      if (!accepted.accepted) {
        return yield* entityError("stale_generation", accepted.reason ?? "The lease was rejected.");
      }
      yield* provider.activate;
      yield* Ref.set(activationRepairNeededRef, false);
      yield* publishStatus;
    }),
    peerDeactivate: Effect.fn("TessEntityService.peerDeactivate")(function* (request) {
      const current = yield* read;
      if (request.generation < current.highestGeneration) return;
      yield* provider.deactivate;
      yield* publishStatus;
    }),
    events: Stream.fromPubSub(pubsub),
  });
});

export const layerWithConfig = (config: TessEntityServiceConfig) =>
  Layer.effect(TessEntityService, make(config));
