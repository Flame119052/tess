// @effect-diagnostics nodeBuiltinImport:off globalRandom:off -- atomic state-file replacement is deliberately synchronous; the temporary name only avoids same-process collisions.
import {
  TessEntityChange,
  TessEntityHost,
  TessEntityLease,
  TessEntityMembership,
  TessEntityMigrationPolicy,
  TessEntityOfflineMergeBatch,
  TessEntityPin,
  TessMigrationRecord,
  defaultTessEntityMigrationPolicy,
} from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

export interface TessEntityGenerationCut {
  readonly generation: number;
  readonly stateVersion: number;
}

export interface TessEntityStoredState {
  readonly schemaVersion: 1;
  readonly localHostId: string;
  readonly highestGeneration: number;
  readonly generationCuts: ReadonlyArray<TessEntityGenerationCut>;
  readonly lease: TessEntityLease | null;
  readonly pendingActivation: { readonly generation: number; readonly sourceHostId: string } | null;
  readonly pendingReconciliation: {
    readonly lease: TessEntityLease;
    readonly previousLocalGeneration: number | null;
  } | null;
  readonly confirmedFailover: { readonly hostId: string; readonly epoch: number } | null;
  readonly pin: TessEntityPin;
  readonly membership: TessEntityMembership;
  readonly policy: TessEntityMigrationPolicy;
  readonly hosts: ReadonlyArray<TessEntityHost>;
  readonly changes: ReadonlyArray<TessEntityChange>;
  /** Divergent local state waiting for the active host's deterministic merge. */
  readonly pendingOfflineMerges: ReadonlyArray<TessEntityOfflineMergeBatch>;
  readonly migrations: ReadonlyArray<TessMigrationRecord>;
}

const StoredStateSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  localHostId: Schema.String,
  highestGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  generationCuts: Schema.Array(
    Schema.Struct({
      generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      stateVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  lease: Schema.NullOr(TessEntityLease),
  pendingActivation: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ generation: Schema.Int, sourceHostId: Schema.String })),
  ),
  pendingReconciliation: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        lease: TessEntityLease,
        previousLocalGeneration: Schema.NullOr(Schema.Int),
      }),
    ),
  ),
  confirmedFailover: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        hostId: Schema.String,
        epoch: Schema.Int,
      }),
    ),
  ),
  pin: TessEntityPin,
  membership: Schema.optionalKey(TessEntityMembership),
  policy: Schema.optionalKey(TessEntityMigrationPolicy),
  hosts: Schema.Array(TessEntityHost),
  changes: Schema.Array(TessEntityChange),
  pendingOfflineMerges: Schema.optionalKey(Schema.Array(TessEntityOfflineMergeBatch)),
  migrations: Schema.Array(TessMigrationRecord),
});

const decodeStoredState = Schema.decodeUnknownSync(StoredStateSchema);

export const initialTessEntityStoredState = (input: {
  readonly localHostId: string;
  readonly nowIso: string;
}): TessEntityStoredState => ({
  schemaVersion: 1,
  localHostId: input.localHostId,
  highestGeneration: 0,
  generationCuts: [],
  lease: null,
  pendingActivation: null,
  pendingReconciliation: null,
  confirmedFailover: null,
  pin: { hostId: null, reason: null, revision: 0, updatedAt: input.nowIso },
  membership: { epoch: 0, voters: [], updatedAt: input.nowIso, reason: "Bootstrap membership." },
  policy: { ...defaultTessEntityMigrationPolicy, updatedAt: input.nowIso },
  hosts: [],
  changes: [],
  pendingOfflineMerges: [],
  migrations: [],
});

/**
 * The entity store is intentionally small and boring: one atomic JSON document per host.
 * Lease state, replication positions, and migration records must survive the process that wrote
 * them, but they do not need the query surface of the main orchestration database.
 */
export class TessEntityStore {
  readonly #path: string;
  readonly #flushDirectory: boolean;
  #state: TessEntityStoredState | undefined;

  constructor(path: string, options: { readonly flushDirectory?: boolean } = {}) {
    this.#path = path;
    this.#flushDirectory = options.flushDirectory ?? true;
  }

  get path(): string {
    return this.#path;
  }

  read(fallback: TessEntityStoredState): TessEntityStoredState {
    if (this.#state !== undefined) return this.#state;
    if (!NodeFS.existsSync(this.#path)) return fallback;
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(this.#path, "utf8"));
    const decoded = decodeStoredState(parsed);
    this.#state = {
      ...decoded,
      pendingActivation: decoded.pendingActivation ?? null,
      pendingReconciliation: decoded.pendingReconciliation ?? null,
      confirmedFailover: decoded.confirmedFailover ?? null,
      membership: decoded.membership ?? {
        epoch: 0,
        voters: [],
        updatedAt: "1970-01-01T00:00:00.000Z",
        reason: "Bootstrap membership.",
      },
      policy: decoded.policy ?? defaultTessEntityMigrationPolicy,
      changes: decoded.changes.slice(-MAX_RETAINED_CHANGES),
      pendingOfflineMerges: decoded.pendingOfflineMerges ?? [],
    };
    return this.#state;
  }

  write(state: TessEntityStoredState): void {
    if (state === this.#state) return;
    const directory = NodePath.dirname(this.#path);
    NodeFS.mkdirSync(directory, { recursive: true });
    const temporary = `${this.#path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    const file = NodeFS.openSync(temporary, "w");
    try {
      NodeFS.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
      NodeFS.fsyncSync(file);
    } finally {
      NodeFS.closeSync(file);
    }
    NodeFS.renameSync(temporary, this.#path);
    if (this.#flushDirectory) {
      const directoryHandle = NodeFS.openSync(directory, "r");
      try {
        NodeFS.fsyncSync(directoryHandle);
      } finally {
        NodeFS.closeSync(directoryHandle);
      }
    }
    this.#state = state;
  }

  update(
    fallback: TessEntityStoredState,
    mutate: (state: TessEntityStoredState) => TessEntityStoredState,
  ): TessEntityStoredState {
    const next = mutate(this.read(fallback));
    this.write(next);
    return next;
  }
}

export const upsertHost = (
  hosts: ReadonlyArray<TessEntityHost>,
  host: TessEntityHost,
): ReadonlyArray<TessEntityHost> => {
  const index = hosts.findIndex((candidate) => candidate.hostId === host.hostId);
  if (index === -1) return [...hosts, host];
  return hosts.map((candidate, position) => (position === index ? host : candidate));
};

export const hostById = (
  hosts: ReadonlyArray<TessEntityHost>,
  hostId: string,
): TessEntityHost | null => hosts.find((host) => host.hostId === hostId) ?? null;

export const latestMigration = (
  migrations: ReadonlyArray<TessMigrationRecord>,
): TessMigrationRecord | null =>
  migrations.reduce<TessMigrationRecord | null>(
    (latest, migration) =>
      latest === null || migration.startedAt > latest.startedAt ? migration : latest,
    null,
  );

export const majorityOf = (clusterSize: number): number => Math.floor(clusterSize / 2) + 1;

export const upsertMigration = (
  migrations: ReadonlyArray<TessMigrationRecord>,
  migration: TessMigrationRecord,
): ReadonlyArray<TessMigrationRecord> => {
  const index = migrations.findIndex(
    (candidate) => candidate.migrationId === migration.migrationId,
  );
  const next =
    index === -1
      ? [migration, ...migrations]
      : migrations.map((candidate, position) => (position === index ? migration : candidate));
  return next.slice(0, 200);
};

const MAX_RETAINED_CHANGES = 16;

export const appendChange = (
  changes: ReadonlyArray<TessEntityChange>,
  change: TessEntityChange,
): ReadonlyArray<TessEntityChange> => {
  if (changes.some((existing) => existing.sequence === change.sequence)) return changes;
  return [...changes, change]
    .sort((left, right) => left.sequence - right.sequence)
    .slice(-MAX_RETAINED_CHANGES);
};
