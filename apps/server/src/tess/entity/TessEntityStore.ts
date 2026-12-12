// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-random -- atomic state-file replacement is deliberately synchronous (lease and generation records must survive a crash); the temporary name only avoids same-process collisions.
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

const { state: _changeState, ...changeRefFields } = TessEntityChange.fields;
const TessEntityChangeRef = Schema.Struct(changeRefFields);
type TessEntityChangeRef = typeof TessEntityChangeRef.Type;

// Each change's portable state, the bulk of the store, lives in its own file and `changeRefs`
// names them. `changes` stays empty so a build from before the split still decodes the document,
// though it starts with no retained changes; the files it cannot see are removed on return.
const StoredDocumentSchema = Schema.Struct({
  ...StoredStateSchema.fields,
  changes: Schema.Array(TessEntityChange).check(Schema.isMaxLength(0)),
  changeRefs: Schema.Array(TessEntityChangeRef),
});
type StoredDocument = typeof StoredDocumentSchema.Type;

const decodeStoredDocument = Schema.decodeUnknownSync(StoredDocumentSchema);
const decodeChange = Schema.decodeUnknownSync(TessEntityChange);

/** Heartbeat bookkeeping: kept in memory and written only alongside a durable change. */
const withoutHeartbeatFields = (host: TessEntityHost) => {
  const {
    lastSeenAt: _seen,
    reachable: _reachable,
    lastStateSyncAt: _sync,
    resources: _r,
    ...rest
  } = host;
  return rest;
};

const changeRef = (change: TessEntityChange): TessEntityChangeRef => {
  const { state: _state, ...ref } = change;
  return ref;
};

const writeFileAtomically = (path: string, contents: string, shouldFlushDirectory: boolean) => {
  const directory = NodePath.dirname(path);
  NodeFS.mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const file = NodeFS.openSync(temporary, "w");
  try {
    NodeFS.writeFileSync(file, contents);
    NodeFS.fsyncSync(file);
  } finally {
    NodeFS.closeSync(file);
  }
  NodeFS.renameSync(temporary, path);
  if (shouldFlushDirectory) flushDirectory(directory);
};

const flushDirectory = (directory: string) => {
  const directoryHandle = NodeFS.openSync(directory, "r");
  try {
    NodeFS.fsyncSync(directoryHandle);
  } finally {
    NodeFS.closeSync(directoryHandle);
  }
};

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
 * The entity store is intentionally small and boring: one atomic JSON document per host, plus one
 * file per retained change. Lease state, replication positions, and migration records must survive
 * the process that wrote them, but they do not need the query surface of the main orchestration
 * database. Heartbeat-only updates stay in memory, so an idle heartbeat writes nothing.
 */
export class TessEntityStore {
  readonly #path: string;
  readonly #flushDirectory: boolean;
  #state: TessEntityStoredState | undefined;
  /** The durable part of the last document written, or undefined when the file needs rewriting. */
  #persistedKey: string | undefined;
  /** The change object last written to each sequence's file. */
  readonly #persistedChanges = new Map<number, TessEntityChange>();

  constructor(path: string, options: { readonly flushDirectory?: boolean } = {}) {
    this.#path = path;
    this.#flushDirectory = options.flushDirectory ?? true;
  }

  get path(): string {
    return this.#path;
  }

  get changesDirectory(): string {
    return NodePath.join(NodePath.dirname(this.#path), "changes");
  }

  read(fallback: TessEntityStoredState): TessEntityStoredState {
    if (this.#state !== undefined) return this.#state;
    if (!NodeFS.existsSync(this.#path)) return fallback;
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(this.#path, "utf8"));
    const legacy = typeof parsed !== "object" || parsed === null || !("changeRefs" in parsed);
    const decoded = legacy
      ? decodeStoredState(parsed)
      : this.#loadDocument(decodeStoredDocument(parsed));
    const state: TessEntityStoredState = {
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
    if (legacy) {
      // Older builds kept every change inline; rewriting splits them out and shrinks the file.
      // A failed rewrite leaves the old file readable and is retried on the next durable write.
      try {
        this.write(state);
      } catch {
        this.#state = state;
      }
    } else {
      this.#state = state;
      this.#persistedKey = durableKey(documentFor(state));
    }
    return state;
  }

  write(state: TessEntityStoredState): void {
    if (state === this.#state) return;
    const document = documentFor(state);
    const key = durableKey(document);
    if (key !== this.#persistedKey) {
      let wroteChange = false;
      for (const change of state.changes) {
        if (this.#persistedChanges.get(change.sequence) === change) continue;
        writeFileAtomically(this.#changePath(change.sequence), JSON.stringify(change), false);
        this.#persistedChanges.set(change.sequence, change);
        wroteChange = true;
      }
      if (wroteChange && this.#flushDirectory) flushDirectory(this.changesDirectory);
      writeFileAtomically(this.#path, `${JSON.stringify(document)}\n`, this.#flushDirectory);
      this.#removeUnreferencedChanges(state.changes);
      this.#persistedKey = key;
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

  #changePath(sequence: number): string {
    return NodePath.join(this.changesDirectory, `${sequence}.json`);
  }

  /** A change whose file is missing or unreadable is dropped: each change is a full state. */
  #loadDocument(document: StoredDocument) {
    const changes: TessEntityChange[] = [];
    for (const ref of document.changeRefs) {
      let change: TessEntityChange;
      try {
        change = decodeChange(
          JSON.parse(NodeFS.readFileSync(this.#changePath(ref.sequence), "utf8")),
        );
      } catch {
        continue;
      }
      if (JSON.stringify(changeRef(change)) !== JSON.stringify(ref)) continue;
      changes.push(change);
      this.#persistedChanges.set(change.sequence, change);
    }
    this.#removeUnreferencedChanges(changes);
    const { changeRefs: _refs, ...stored } = document;
    return { ...stored, changes };
  }

  /** Also removes files a crash or an older build left behind, which no document names. */
  #removeUnreferencedChanges(changes: ReadonlyArray<TessEntityChange>) {
    const referenced = new Set(changes.map((change) => change.sequence));
    const files = NodeFS.existsSync(this.changesDirectory)
      ? NodeFS.readdirSync(this.changesDirectory)
      : [];
    for (const file of files) {
      const sequence = Number(file.replace(/\.json$/u, ""));
      if (referenced.has(sequence)) continue;
      NodeFS.rmSync(NodePath.join(this.changesDirectory, file), { force: true });
      this.#persistedChanges.delete(sequence);
    }
  }
}

const documentFor = (state: TessEntityStoredState): StoredDocument => ({
  ...state,
  changes: [],
  changeRefs: state.changes.map(changeRef),
});

// Pending merge batches carry full states and stay unchanged across heartbeats.
const batchKeys = new WeakMap<TessEntityOfflineMergeBatch, string>();
const batchKey = (batch: TessEntityOfflineMergeBatch) => {
  const cached = batchKeys.get(batch);
  if (cached !== undefined) return cached;
  const key = JSON.stringify(batch);
  batchKeys.set(batch, key);
  return key;
};

const durableKey = (document: StoredDocument) =>
  JSON.stringify({
    ...document,
    hosts: document.hosts.map(withoutHeartbeatFields),
    pendingOfflineMerges: (document.pendingOfflineMerges ?? []).map(batchKey),
  });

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
