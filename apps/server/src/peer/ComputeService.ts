import {
  type ComputeLandedResult,
  MAX_COMPUTE_OUTBOX_PULL_BYTES,
  type ComputeOutboxEntry,
  ComputeOutboxEntry as ComputeOutboxEntrySchema,
  EnvironmentId,
  ProjectId as ProjectIdValue,
  ThreadId as ThreadIdValue,
  type ComputeResultStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";
import * as HandoffGit from "./handoff/HandoffGit.ts";

/**
 * A compute fork on the machine running it: its thread, worktree, base
 * commit, and host task. Cleanup removes it only after the host's ack.
 */
export const ComputeForkRecord = Schema.Struct({
  computeId: Schema.String,
  threadId: Schema.String,
  projectId: Schema.String,
  repoRoot: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
  baseCommit: Schema.String,
  baseBranch: Schema.NullOr(Schema.String),
  hostEnvironmentId: Schema.String,
  hostThreadId: Schema.String,
  resultBranch: Schema.String,
  createdAt: Schema.String,
});
export type ComputeForkRecord = typeof ComputeForkRecord.Type;

const decodeRecordJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ComputeForkRecord));
const encodeRecordJson = Schema.encodeEffect(Schema.fromJsonString(ComputeForkRecord));

const landedRecordSchema = Schema.Struct({
  resultId: Schema.String,
  branch: Schema.String,
  senderEnvironmentId: Schema.optional(Schema.String),
  tip: Schema.String,
  snapshot: Schema.String,
  status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
  summary: Schema.String,
  landedAt: Schema.String,
});
const decodeLandedJson = Schema.decodeUnknownEffect(Schema.fromJsonString(landedRecordSchema));
const encodeLandedJson = Schema.encodeEffect(Schema.fromJsonString(landedRecordSchema));

/** What this machine delegated to a peer: the only result, peer, and branch a land may match. */
export const DelegatedComputeRecord = Schema.Struct({
  computeId: Schema.String,
  environmentId: Schema.String,
  resultBranch: Schema.String,
  projectId: Schema.optionalKey(ProjectIdValue),
});
export type DelegatedComputeRecord = typeof DelegatedComputeRecord.Type;

const decodeDelegationJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DelegatedComputeRecord),
);
const encodeDelegationJson = Schema.encodeEffect(Schema.fromJsonString(DelegatedComputeRecord));

/** One preserved or failed item from an orphan sweep, with the reason why. */
export type ComputeJanitorItem = { readonly id: string; readonly reason: string };

/**
 * What an orphan sweep did: `removed` is verified gone only; `skipped` was
 * deliberately preserved; `errors` failed or unverified removal.
 */
export type ComputeOrphanSweepReport = {
  readonly removed: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<ComputeJanitorItem>;
  readonly errors: ReadonlyArray<ComputeJanitorItem>;
};

/** A result the peer was told will never land, so its follower stops waiting. */
const Tombstone = Schema.Struct({
  resultId: Schema.String,
  kind: Schema.Literals(["discarded", "expired"]),
  at: Schema.String,
});
type Tombstone = typeof Tombstone.Type;
const decodeTombstoneJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Tombstone));
const encodeTombstoneJson = Schema.encodeEffect(Schema.fromJsonString(Tombstone));

const MAX_OUTBOX_ENTRIES = 200;
const MAX_OUTBOX_BYTES = 512 * 1024 * 1024;
const MAX_OUTBOX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const TOMBSTONE_RETENTION_MS = MAX_OUTBOX_AGE_MS;
export const changedResultMessage = (resultId: string) =>
  `Compute result ${resultId} changed after it was pulled; pull it again before acknowledging.`;

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/** Files name themselves after the id; anything odd in one is flattened away. */
const fileStem = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128);

export class ComputeService extends Context.Service<
  ComputeService,
  {
    /** Records a forked task's worktree. Idempotent on `computeId`. */
    readonly registerFork: (record: ComputeForkRecord) => Effect.Effect<void>;
    /** Records a task this machine delegated, so a land can be matched to it. */
    readonly registerDelegation: (record: DelegatedComputeRecord) => Effect.Effect<void>;
    readonly delegationById: (
      computeId: string,
    ) => Effect.Effect<Option.Option<DelegatedComputeRecord>>;
    readonly forkByThread: (threadId: ThreadId) => Effect.Effect<Option.Option<ComputeForkRecord>>;
    readonly forkById: (computeId: string) => Effect.Effect<Option.Option<ComputeForkRecord>>;
    /** Forgets a fork after its result landed (or was discarded by its user). */
    readonly removeFork: (computeId: string) => Effect.Effect<void>;
    /** The host-side record of a landed result, when this machine landed it. */
    readonly landed: (resultId: string) => Effect.Effect<Option.Option<ComputeLandedResult>>;
    /** Forgets a landed record once the delegating task's follower has read it. */
    readonly deleteLanded: (resultId: string) => Effect.Effect<void>;
    readonly recordLanded: (landed: ComputeLandedResult) => Effect.Effect<void>;
    /**
     * Lands one result bundle in this environment's checkout: the branch
     * moves to the snapshot, and the landed record the delegating task's
     * follower reads is written. Idempotent on the result id.
     */
    readonly landOnHost: (input: {
      readonly repoRoot: string;
      readonly bundlePath: string;
      readonly resultId: string;
      readonly branch: string;
      readonly tip: string;
      readonly snapshot: string;
      readonly status: ComputeLandedResult["status"];
      readonly summary: string;
      readonly senderEnvironmentId?: EnvironmentId | undefined;
    }) => Effect.Effect<
      { readonly branch: string; readonly alreadyLanded: boolean },
      HandoffGit.HandoffGitError
    >;
    /**
     * Packs a finished fork's worktree into the durable outbox. Idempotent:
     * a result already pending there is returned as it stands.
     */
    readonly prepareResult: (
      record: ComputeForkRecord,
      status: ComputeResultStatus,
      summary: string,
    ) => Effect.Effect<ComputeOutboxEntry, HandoffGit.HandoffGitError>;
    /** Every pending result in the outbox, oldest first. */
    readonly listOutbox: () => Effect.Effect<ReadonlyArray<ComputeOutboxEntry>>;
    /**
     * Reads one pending result for the host it was delegated to, refreshing the
     * packed work first when a later terminal run finished. Returns a bounded
     * base64 chunk of the bundle for `offset`.
     */
    readonly pullOutboxEntry: (input: {
      readonly resultId: string;
      readonly hostEnvironmentId: EnvironmentId;
      readonly offset?: number | undefined;
      readonly maxBytes?: number | undefined;
    }) => Effect.Effect<
      {
        readonly resultId: string;
        readonly entry: ComputeOutboxEntry;
        readonly bundleBytes: number;
        readonly offset: number;
        readonly nextOffset: number;
        readonly complete: boolean;
        readonly chunkBase64: string;
      },
      string
    >;
    /**
     * Removes a pending result the host acknowledged landing (pulled from this
     * outbox), cleaning up its worktree, branch, bundle, and fork record.
     * Returns false when there is no pending entry, so repeats are harmless.
     */
    readonly ackOutboxEntry: (input: {
      readonly revision?: number | undefined;
      readonly snapshot?: string;
      readonly resultId: string;
      readonly hostEnvironmentId: EnvironmentId;
    }) => Effect.Effect<boolean, string>;
    /**
     * One delivery attempt to the delegating host: upload the bundle, land
     * it there, and only on that acknowledgement remove the worktree and
     * the outbox entry. Any failure leaves the entry, with backoff recorded.
     */
    readonly deliver: (resultId: string) => Effect.Effect<{
      readonly resultId: string;
      readonly delivered: boolean;
      readonly branch: string | null;
      readonly error: string | null;
    }>;
    /** Removes a pending result, its worktree, and its fork record. */
    readonly discard: (resultId: string) => Effect.Effect<boolean>;
    /**
     * Removes orphaned compute worktrees, branches, and bundles past the
     * age bound with no live job. Returns only what was actually removed
     * (verified gone); never touches a worktree that is not marked ours,
     * a dirty worktree, or a branch holding commits found nowhere else.
     */
    readonly sweepOrphans: () => Effect.Effect<ReadonlyArray<string>>;
    /** Like `sweepOrphans`, plus every skipped and failed item with its reason. */
    readonly sweepOrphansReport: () => Effect.Effect<ComputeOrphanSweepReport>;
    /** Watches forked threads: prepares and delivers results as runs end. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/ComputeService") {}

type ComputeThreads = Pick<
  ThreadManagement.ThreadManagementServiceShape,
  "getThreadRecords" | "streamDomainEvents"
>;

const make = Effect.fn("ComputeService.make")(function* (reader?: ComputeThreads) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const forksDir = path.join(config.stateDir, "compute", "forks");
  const landedDir = path.join(config.stateDir, "compute", "landed");
  const delegationsDir = path.join(config.stateDir, "compute", "delegations");
  const forkPath = (computeId: string) => path.join(forksDir, `${fileStem(computeId)}.json`);
  const landedPath = (resultId: string) => path.join(landedDir, `${fileStem(resultId)}.json`);
  const delegationPath = (computeId: string) =>
    path.join(delegationsDir, `${fileStem(computeId)}.json`);

  const readJson = (target: string) =>
    fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => null));

  const registerFork: ComputeService["Service"]["registerFork"] = Effect.fn(
    "ComputeService.registerFork",
  )(function* (record) {
    yield* fileSystem
      .makeDirectory(forksDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(
        forkPath(record.computeId),
        `${yield* encodeRecordJson(record).pipe(Effect.orElseSucceed(() => "{}"))}\n`,
      )
      .pipe(Effect.ignore);
  });

  const readFork = Effect.fn("ComputeService.readFork")(function* (target: string) {
    const text = yield* readJson(target);
    if (text === null) return Option.none<ComputeForkRecord>();
    return yield* decodeRecordJson(text).pipe(Effect.option);
  });

  const forkById: ComputeService["Service"]["forkById"] = (computeId) =>
    readFork(forkPath(computeId));

  const forkByThread: ComputeService["Service"]["forkByThread"] = Effect.fn(
    "ComputeService.forkByThread",
  )(function* (threadId) {
    const names = yield* fileSystem
      .readDirectory(forksDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const records = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) => readFork(path.join(forksDir, name)),
      { concurrency: 4 },
    );
    const found = records.find(
      (record) => Option.isSome(record) && record.value.threadId === threadId,
    );
    return found ?? Option.none<ComputeForkRecord>();
  });

  const removeFork: ComputeService["Service"]["removeFork"] = (computeId) =>
    fileSystem.remove(forkPath(computeId), { force: true }).pipe(Effect.ignore);

  const landed: ComputeService["Service"]["landed"] = Effect.fn("ComputeService.landed")(
    function* (resultId) {
      const text = yield* readJson(landedPath(resultId));
      if (text === null) return Option.none<ComputeLandedResult>();
      const decoded = yield* decodeLandedJson(text).pipe(Effect.option);
      if (Option.isNone(decoded)) return Option.none<ComputeLandedResult>();
      return Option.some(decoded.value as ComputeLandedResult);
    },
  );

  const recordLanded: ComputeService["Service"]["recordLanded"] = Effect.fn(
    "ComputeService.recordLanded",
  )(function* (record) {
    yield* fileSystem
      .makeDirectory(landedDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(
        landedPath(record.resultId),
        `${yield* encodeLandedJson(record).pipe(Effect.orElseSucceed(() => "{}"))}\n`,
      )
      .pipe(Effect.ignore);
  });

  const registerDelegation: ComputeService["Service"]["registerDelegation"] = Effect.fn(
    "ComputeService.registerDelegation",
  )(function* (record) {
    yield* fileSystem
      .makeDirectory(delegationsDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(
        delegationPath(record.computeId),
        `${yield* encodeDelegationJson(record).pipe(Effect.orElseSucceed(() => "{}"))}\n`,
      )
      .pipe(Effect.ignore);
  });

  const delegationById: ComputeService["Service"]["delegationById"] = Effect.fn(
    "ComputeService.delegationById",
  )(function* (computeId) {
    const text = yield* readJson(delegationPath(computeId));
    if (text === null) return Option.none<DelegatedComputeRecord>();
    return yield* decodeDelegationJson(text).pipe(Effect.option);
  });

  const deleteLanded: ComputeService["Service"]["deleteLanded"] = Effect.fn(
    "ComputeService.deleteLanded",
  )(function* (resultId) {
    yield* fileSystem.remove(landedPath(resultId), { force: true }).pipe(Effect.ignore);
  });

  const handoffGit = yield* Effect.serviceOption(HandoffGit.HandoffGit);

  /**
   * Per-result lock for worker outbox mutations and host branch/receipt updates.
   * Never take the same key twice in one fiber; other results stay concurrent.
   */
  const resultLocks = yield* KeyedLock.make<string>();

  const landOnHost: ComputeService["Service"]["landOnHost"] = Effect.fn(
    "ComputeService.landOnHost",
  )(function* (input) {
    if (Option.isNone(handoffGit)) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "land",
        detail: "Landing a compute result is not available on this machine.",
      });
    }
    return yield* resultLocks.withLock(
      input.resultId,
      Effect.gen(function* () {
        const landedResult = yield* handoffGit.value.landBundle({
          repoRoot: input.repoRoot,
          bundlePath: input.bundlePath,
          branch: input.branch,
          tip: input.tip,
          snapshot: input.snapshot,
        });
        // A delayed replay must never overwrite the record for a newer landing.
        if (landedResult.superseded) return { branch: landedResult.branch, alreadyLanded: true };
        yield* recordLanded({
          resultId: input.resultId,
          branch: input.branch,
          ...(input.senderEnvironmentId === undefined
            ? {}
            : { senderEnvironmentId: input.senderEnvironmentId }),
          tip: input.tip,
          snapshot: input.snapshot,
          status: input.status,
          summary: input.summary,
          landedAt: DateTime.formatIso(yield* DateTime.now),
        });
        return landedResult;
      }),
    );
  });

  const threadsSvc =
    reader === undefined
      ? yield* Effect.serviceOption(ThreadManagement.ThreadManagementService)
      : Option.some(reader);
  const forwardingSvc = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const linksSvc = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const httpSvc = yield* Effect.serviceOption(HttpClient.HttpClient);
  const identitiesSvc = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );
  const hereSvc = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const vcsSvc = yield* Effect.serviceOption(VcsProcess.VcsProcess);

  const errorText = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    if (
      error !== null &&
      typeof error === "object" &&
      "message" in error &&
      typeof (error as { message: unknown }).message === "string"
    ) {
      return (error as { message: string }).message;
    }
    return "unknown error";
  };

  /** Existence that errs towards "present": a failed check must preserve, never reclaim. */
  const pathExists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));

  /** Runs git for the janitor's safety checks; fails (never guesses) when unwired. */
  const gitText = Effect.fn("ComputeService.gitText")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    if (Option.isNone(vcsSvc)) {
      return yield* Effect.fail("git is not available on this machine");
    }
    return (yield* vcsSvc.value
      .run({ operation: "ComputeService.janitor", command: "git", cwd, args, timeoutMs: 30_000 })
      .pipe(Effect.mapError((error) => errorText(error)))).stdout;
  });

  const outboxDir = path.join(config.stateDir, "compute", "outbox");
  const outboxEntryPath = (resultId: string) => path.join(outboxDir, `${fileStem(resultId)}.json`);
  const tombstonesDir = path.join(config.stateDir, "compute", "tombstones");
  const tombstonePath = (resultId: string) =>
    path.join(tombstonesDir, `${fileStem(resultId)}.json`);

  const readTombstone = Effect.fn("ComputeService.readTombstone")(function* (resultId: string) {
    const text = yield* readJson(tombstonePath(resultId));
    if (text === null) return Option.none<Tombstone>();
    return yield* decodeTombstoneJson(text).pipe(Effect.option);
  });

  const writeTombstone = Effect.fn("ComputeService.writeTombstone")(function* (
    resultId: string,
    kind: Tombstone["kind"],
  ) {
    yield* fileSystem
      .makeDirectory(tombstonesDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(
        tombstonePath(resultId),
        `${yield* encodeTombstoneJson({
          resultId,
          kind,
          at: DateTime.formatIso(yield* DateTime.now),
        }).pipe(Effect.orElseSucceed(() => "{}"))}\n`,
      )
      .pipe(Effect.ignore);
  });

  const storedEntrySchema = Schema.Struct({
    ...ComputeOutboxEntrySchema.fields,
    bundlePath: Schema.String,
    nextAttemptAt: Schema.Number,
    /** The terminal run whose reply and work were packed; internal, never on the wire. */
    sourceRunId: Schema.optional(Schema.String),
    /** A legacy receipt is ambiguous if a host pulled an earlier revision. */
    firstPulledRevision: Schema.optional(Schema.Number),
    /** A successful upload or pull can reach the host before we hear back. */
    offeredSnapshot: Schema.optional(Schema.String),
  });
  type StoredEntry = typeof storedEntrySchema.Type;
  const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(storedEntrySchema));
  const encodeStored = Schema.encodeEffect(Schema.fromJsonString(storedEntrySchema));
  const wireEntry = (stored: StoredEntry): ComputeOutboxEntry => {
    const {
      bundlePath: _bundlePath,
      nextAttemptAt: _next,
      sourceRunId: _sourceRunId,
      firstPulledRevision: _firstPulledRevision,
      offeredSnapshot: _offeredSnapshot,
      ...entry
    } = stored;
    return entry;
  };

  const readStored = Effect.fn("ComputeService.readStored")(function* (resultId: string) {
    const text = yield* readJson(outboxEntryPath(resultId));
    if (text === null) return Option.none<StoredEntry>();
    return yield* decodeStored(text).pipe(Effect.option);
  });

  const writeStored = Effect.fn("ComputeService.writeStored")(function* (stored: StoredEntry) {
    // Readers outside the per-result lock (including recovery) must always
    // see one complete entry paired with its own bundle.
    const target = outboxEntryPath(stored.resultId);
    const staging = `${target}.tmp`;
    return yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(outboxDir, { recursive: true });
      const json = yield* encodeStored(stored);
      yield* fileSystem.writeFileString(staging, `${json}\n`);
      yield* fileSystem.rename(staging, target);
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
  });

  const listStored = Effect.fn("ComputeService.listStored")(function* () {
    const names = yield* fileSystem
      .readDirectory(outboxDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const stored = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) =>
        Effect.gen(function* () {
          const text = yield* readJson(path.join(outboxDir, name));
          if (text === null) return Option.none<StoredEntry>();
          return yield* decodeStored(text).pipe(Effect.option);
        }),
      { concurrency: 4 },
    );
    return stored
      .filter(Option.isSome)
      .map((entry) => entry.value)
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  });

  const samePackedResult = (a: StoredEntry, b: StoredEntry) =>
    a.revision === b.revision &&
    a.tip === b.tip &&
    a.snapshot === b.snapshot &&
    a.status === b.status &&
    a.summary === b.summary &&
    a.sourceRunId === b.sourceRunId;

  const EXPIRED_PENDING_MESSAGE =
    "Expired after 30 days in the outbox; retained for delivery retry or explicit discard.";

  /** Age of a stored entry; unparseable timestamps count as newborn (never expired). */
  const entryAgeMs = (entry: StoredEntry, nowMs: number) => {
    const created = DateTime.make(entry.createdAt);
    return Option.isSome(created) ? nowMs - DateTime.toEpochMillis(created.value) : 0;
  };

  /**
   * Entries past the age cap are marked expired and backed off, never
   * age-deleted: a pending result's bundle and worktree may be the only
   * copy, and only an acknowledged delivery or an explicit discard may
   * destroy them. Explicit `deliver` retries ignore the backoff.
   */
  const pruneExpired = Effect.fn("ComputeService.pruneExpired")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    for (const entry of yield* listStored()) {
      if (
        entryAgeMs(entry, nowMs) > MAX_OUTBOX_AGE_MS &&
        entry.lastError !== EXPIRED_PENDING_MESSAGE
      ) {
        yield* resultLocks.withLock(
          entry.resultId,
          Effect.gen(function* () {
            const currentOpt = yield* readStored(entry.resultId);
            if (Option.isNone(currentOpt)) return;
            const current = currentOpt.value;
            if (
              entryAgeMs(current, nowMs) <= MAX_OUTBOX_AGE_MS ||
              current.lastError === EXPIRED_PENDING_MESSAGE
            ) {
              return;
            }
            yield* writeStored({
              ...current,
              lastError: EXPIRED_PENDING_MESSAGE,
              updatedAt: DateTime.formatIso(now),
              nextAttemptAt: nowMs + MAX_OUTBOX_AGE_MS,
            });
            yield* Effect.logWarning("compute janitor marked a stale result expired (retained)", {
              resultId: current.resultId,
            });
          }),
        );
      }
    }
    const names = yield* fileSystem
      .readDirectory(tombstonesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of names.filter((candidate) => candidate.endsWith(".json"))) {
      const text = yield* readJson(path.join(tombstonesDir, name));
      if (text === null) continue;
      const tombstone = yield* decodeTombstoneJson(text).pipe(Effect.option);
      if (Option.isNone(tombstone)) continue;
      const atMs = DateTime.toEpochMillis(
        Option.getOrElse(DateTime.make(tombstone.value.at), () => now),
      );
      if (nowMs - atMs > TOMBSTONE_RETENTION_MS) {
        yield* fileSystem
          .remove(path.join(tombstonesDir, name), { force: true })
          .pipe(Effect.ignore);
      }
    }
  });

  /** True when a packed result changed nothing: tip still the base commit, snapshot tree the base tree. */
  const packedEmpty = Effect.fn("ComputeService.packedEmpty")(function* (
    worktreePath: string,
    baseCommit: string,
    tip: string,
    snapshot: string,
  ) {
    if (tip !== baseCommit) return undefined;
    const treeOf = (commit: string) =>
      gitText(worktreePath, ["rev-parse", `${commit}^{tree}`]).pipe(
        Effect.map((tree) => tree.trim()),
        Effect.option,
      );
    const snapshotTree = yield* treeOf(snapshot);
    const baseTree = yield* treeOf(baseCommit);
    return Option.isSome(snapshotTree) &&
      Option.isSome(baseTree) &&
      snapshotTree.value === baseTree.value
      ? true
      : undefined;
  });

  const prepareResultLocked = Effect.fn("ComputeService.prepareResultInternal")(function* (
    record: ComputeForkRecord,
    status: ComputeResultStatus,
    summary: string,
    sourceRunId?: string,
  ) {
    const existing = yield* readStored(record.computeId);
    if (Option.isSome(existing)) return wireEntry(existing.value);
    if (Option.isNone(handoffGit)) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "pack",
        detail: "Packing a compute result is not available on this machine.",
      });
    }
    const pending = yield* listStored();
    if (pending.length >= MAX_OUTBOX_ENTRIES) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "pack",
        detail: `This machine's compute outbox already holds ${pending.length} pending results; discard or deliver some before more work is packed.`,
      });
    }
    let pendingBytes = 0;
    for (const entry of pending) {
      pendingBytes += yield* fileSystem.stat(entry.bundlePath).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.orElseSucceed(() => 0),
      );
    }
    if (pendingBytes >= MAX_OUTBOX_BYTES) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "pack",
        detail:
          "This machine's compute outbox is over its size cap; discard or deliver pending results before more work is packed.",
      });
    }
    yield* fileSystem
      .makeDirectory(outboxDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    const packed = yield* handoffGit.value.pack({
      cwd: record.worktreePath,
      handoffId: record.computeId,
      outDir: outboxDir,
      computeResult: {},
    });
    const repositoryKey = Option.isSome(identitiesSvc)
      ? ((yield* identitiesSvc.value
          .resolve(record.repoRoot)
          .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey ?? null)
      : null;
    const empty = yield* packedEmpty(
      record.worktreePath,
      record.baseCommit,
      packed.tip,
      packed.snapshot,
    );
    const now = DateTime.formatIso(yield* DateTime.now);
    const stored: StoredEntry = {
      revision: 0,
      resultId: record.computeId,
      threadId: ThreadIdValue.make(record.threadId),
      projectId: record.projectId === "" ? null : ProjectIdValue.make(record.projectId),
      worktreePath: record.worktreePath,
      branch: record.branch,
      baseCommit: record.baseCommit,
      tip: packed.tip,
      snapshot: packed.snapshot,
      status,
      summary: summary.slice(0, 100_000),
      resultBranch: record.resultBranch,
      hostEnvironmentId: EnvironmentId.make(record.hostEnvironmentId),
      repositoryKey,
      attempts: 0,
      lastError: null,
      ...(empty === undefined ? {} : { empty }),
      createdAt: now,
      updatedAt: now,
      bundlePath: packed.bundlePath,
      nextAttemptAt: 0,
      ...(sourceRunId === undefined ? {} : { sourceRunId }),
    };
    if (!(yield* writeStored(stored))) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "pack",
        detail: "Could not save the result to the compute outbox. The working files were kept.",
      });
    }
    return wireEntry(stored);
  });

  const prepareResultForRecord = Effect.fn("ComputeService.prepareResultForRecord")(function* (
    record: ComputeForkRecord,
    status: ComputeResultStatus,
    summary: string,
    sourceRunId?: string,
  ) {
    yield* pruneExpired();
    return yield* resultLocks.withLock(
      record.computeId,
      prepareResultLocked(record, status, summary, sourceRunId),
    );
  });

  const prepareResult: ComputeService["Service"]["prepareResult"] = Effect.fn(
    "ComputeService.prepareResult",
  )(function* (record, status, summary) {
    return yield* prepareResultForRecord(record, status, summary);
  });

  const listOutbox: ComputeService["Service"]["listOutbox"] = Effect.fn(
    "ComputeService.listOutbox",
  )(function* () {
    return (yield* listStored()).map(wireEntry);
  });

  /** The thread's latest run, when it ended and carries an id to compare across packs. */
  const latestTerminalRun = Effect.fn("ComputeService.latestTerminalRun")(function* (
    threadId: ThreadId,
  ) {
    if (Option.isNone(threadsSvc)) {
      return Option.none<{ readonly id: string; readonly status: ComputeResultStatus }>();
    }
    const reads = yield* threadsSvc.value
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    const latest = reads?.runs.at(-1);
    if (latest === undefined || !TERMINAL_RUN_STATUSES.has(latest.status)) {
      return Option.none<{ readonly id: string; readonly status: ComputeResultStatus }>();
    }
    const id = String(latest.id ?? "");
    if (id === "") {
      return Option.none<{ readonly id: string; readonly status: ComputeResultStatus }>();
    }
    return Option.some({ id, status: terminalStatus(latest.status) });
  });

  // A new turn may start after packing, even before it touches any files.
  const stillLatestRun = Effect.fn("ComputeService.stillLatestRun")(function* (
    stored: StoredEntry,
  ) {
    if (stored.sourceRunId === undefined || Option.isNone(threadsSvc)) return true;
    const run = yield* latestTerminalRun(ThreadIdValue.make(stored.threadId));
    return Option.isSome(run) && run.value.id === stored.sourceRunId;
  });

  /**
   * After the host's ack (or an explicit discard): worktree, branch, entry,
   * record. Removal failure fails everything before bundle/entry/record go,
   * so the pending result stays retryable. Callers hold resultLocks.
   */
  const cleanupEntry = Effect.fn("ComputeService.cleanupEntry")(function* (
    stored: StoredEntry,
    disposition: "discard" | "delivered",
  ) {
    if (Option.isSome(handoffGit)) {
      const record = yield* forkById(stored.resultId);
      const repoRoot = Option.isSome(record) ? record.value.repoRoot : stored.worktreePath;
      const removal = yield* handoffGit.value.removeComputeWorktree({
        repoRoot,
        worktreePath: stored.worktreePath,
        branch: stored.branch,
        // Only the exact work packed into this result may be destroyed:
        // a moved tip or post-pack edits fail the removal inside HandoffGit.
        expectedTip: stored.tip,
        expectedMarker: stored.resultId,
        ...(disposition === "delivered" ? { deliveredSnapshot: stored.snapshot } : {}),
      });
      if (removal === "kept") {
        yield* Effect.logInfo("Kept the worker checkout with uncommitted changes after delivery", {
          resultId: stored.resultId,
          branch: stored.branch,
        });
      } else if (yield* fileSystem.exists(stored.worktreePath)) {
        return yield* Effect.fail<string>(
          `Compute worktree ${stored.worktreePath} is still present after removal.`,
        );
      }
    }
    yield* fileSystem.remove(stored.bundlePath, { force: true }).pipe(Effect.ignore);
    yield* fileSystem.remove(outboxEntryPath(stored.resultId), { force: true }).pipe(Effect.ignore);
    yield* removeFork(stored.resultId);
  });

  const discard: ComputeService["Service"]["discard"] = Effect.fn("ComputeService.discard")(
    function* (resultId) {
      return yield* resultLocks.withLock(
        resultId,
        Effect.gen(function* () {
          const stored = yield* readStored(resultId);
          if (Option.isNone(stored)) return false;
          const cleaned = yield* cleanupEntry(stored.value, "discard").pipe(Effect.option);
          if (Option.isNone(cleaned)) {
            yield* Effect.logWarning("compute discard cleanup failed; result kept pending", {
              resultId,
            });
            return false;
          }
          yield* writeTombstone(resultId, "discarded");
          return true;
        }),
      );
    },
  );

  const backoffMs = (attempts: number) =>
    Math.min(30 * 60_000, 30_000 * 2 ** Math.min(attempts, 10));

  /** Record a failed attempt against the same packed result, never a removed or newer one. */
  const recordFailureLocked = Effect.fn("ComputeService.recordFailure")(function* (
    stored: StoredEntry,
    text: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const stillPending = yield* readStored(stored.resultId);
    if (Option.isNone(stillPending)) return;
    const fresh = stillPending.value;
    if (!samePackedResult(stored, fresh)) return;
    yield* writeStored({
      ...fresh,
      attempts: fresh.attempts + 1,
      lastError: text,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
      nextAttemptAt: nowMs + backoffMs(fresh.attempts),
    });
  });

  // Never hold the result lock over a network call. On return, check for a
  // newer result or expiry before cleanup. Only explicit retries clear expiry.
  const deliverWithMode = Effect.fn("ComputeService.deliver")(function* (
    resultId: string,
    automatic: boolean,
  ) {
    type PreparedDelivery =
      | {
          readonly kind: "done";
          readonly result: {
            readonly resultId: string;
            readonly delivered: boolean;
            readonly branch: string | null;
            readonly error: string | null;
          };
        }
      | {
          readonly kind: "ready";
          readonly stored: StoredEntry;
          readonly bytes: Uint8Array;
        };
    const prepared: PreparedDelivery = yield* resultLocks.withLock(
      resultId,
      Effect.gen(function* () {
        const missing = (tombstone: Option.Option<Tombstone>) =>
          Effect.succeed<PreparedDelivery>({
            kind: "done" as const,
            result: {
              resultId,
              delivered: false,
              branch: null,
              error:
                Option.isSome(tombstone) && tombstone.value.kind === "discarded"
                  ? `Discarded result ${resultId} in this machine's outbox.`
                  : Option.isSome(tombstone)
                    ? `Expired result ${resultId} in this machine's outbox.`
                    : `No pending result ${resultId} in this machine's outbox.`,
            },
          });
        const storedOpt = yield* readStored(resultId);
        if (Option.isNone(storedOpt)) return yield* missing(yield* readTombstone(resultId));
        let stored = storedOpt.value;
        if (
          automatic &&
          (stored.lastError === EXPIRED_PENDING_MESSAGE ||
            entryAgeMs(stored, DateTime.toEpochMillis(yield* DateTime.now)) > MAX_OUTBOX_AGE_MS)
        ) {
          return {
            kind: "done" as const,
            result: { resultId, delivered: false, branch: null, error: EXPIRED_PENDING_MESSAGE },
          };
        }
        if (!automatic && stored.lastError === EXPIRED_PENDING_MESSAGE) {
          // An explicit retry overrides the expiry backoff.
          stored = {
            ...stored,
            lastError: null,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
            nextAttemptAt: 0,
          };
          yield* writeStored(stored);
        }
        const refreshed = yield* refreshPendingResultLocked(stored);
        if (Option.isNone(refreshed)) {
          return {
            kind: "done" as const,
            result: {
              resultId,
              delivered: false,
              branch: null,
              error: changedResultMessage(resultId),
            },
          };
        }
        stored = refreshed.value;
        const bytes = yield* fileSystem.readFile(stored.bundlePath).pipe(
          Effect.mapError(() => "The result bundle could not be read."),
          Effect.result,
        );
        if (Result.isFailure(bytes)) {
          const text = bytes.failure;
          yield* recordFailureLocked(stored, text);
          return {
            kind: "done" as const,
            result: { resultId, delivered: false, branch: null, error: text },
          };
        }
        return { kind: "ready" as const, stored, bytes: bytes.success };
      }),
    );
    if (prepared.kind === "done") return prepared.result;
    const stored = prepared.stored;
    const bytes = prepared.bytes;
    const bundleBytes = bytes.byteLength;
    const attempt = Effect.gen(function* () {
      if (Option.isNone(forwardingSvc) || Option.isNone(linksSvc) || Option.isNone(httpSvc)) {
        return yield* Effect.fail("delivery is not wired on this machine");
      }
      if (Option.isNone(threadsSvc) || Option.isNone(hereSvc)) {
        return yield* Effect.fail("delivery is not wired on this machine");
      }
      const forwarding = forwardingSvc.value;
      const links = linksSvc.value;
      const httpClient = httpSvc.value;
      const thread = yield* threadsSvc.value.getThreadRecords(stored.threadId, []).pipe(
        Effect.map((records) => records.thread),
        Effect.mapError(() => "the finished thread could not be read here"),
      );
      const hereId = yield* hereSvc.value.getEnvironmentId.pipe(
        Effect.mapError(() => "this machine's identity could not be read"),
      );
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId: hereId,
        requestNamespace: `compute:${stored.threadId}`,
        thread: {
          threadId: stored.threadId,
          providerSessionId: `compute:${stored.threadId}`,
          providerInstanceId: thread.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const preparedUpload = yield* forwarding
        .call(
          scope,
          AttachmentToolkit.tools.t3_attachment_prepare_upload,
          stored.hostEnvironmentId,
          {
            upload: {
              type: "file",
              name: `${stored.resultId}.bundle`,
              mimeType: "application/x-git-bundle",
              sizeBytes: bundleBytes,
            },
          },
        )
        .pipe(Effect.mapError((error) => error.message));
      const resolved = yield* links
        .resolve(stored.hostEnvironmentId)
        .pipe(Effect.mapError((error) => error.message));
      const response = yield* httpClient
        .execute(
          HttpClientRequest.post(`${resolved.url}${preparedUpload.relativeUrl}`).pipe(
            HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/x-git-bundle")),
          ),
        )
        .pipe(Effect.mapError(() => "The delegating host stopped answering mid-upload."));
      if (response.status !== 204) {
        const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
        return yield* Effect.fail(
          `The delegating host refused the result bundle (HTTP ${response.status})${detail === "" ? "." : `: ${detail.slice(0, 300)}`}`,
        );
      }
      const label =
        (yield* links.get(stored.hostEnvironmentId).pipe(
          Effect.map((link) => Option.getOrUndefined(link)?.label),
          Effect.orElseSucceed(() => undefined),
        )) ?? hereId;
      yield* resultLocks.withLock(
        resultId,
        Effect.gen(function* () {
          const pending = yield* readStored(resultId);
          if (Option.isNone(pending) || !samePackedResult(stored, pending.value)) {
            return yield* Effect.fail(changedResultMessage(resultId));
          }
          if (pending.value.offeredSnapshot !== stored.snapshot) {
            if (!(yield* writeStored({ ...pending.value, offeredSnapshot: stored.snapshot }))) {
              return yield* Effect.fail("The result could not be marked for delivery. Try again.");
            }
          }
        }),
      );
      const landed = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_compute_land, stored.hostEnvironmentId, {
          environmentId: stored.hostEnvironmentId,
          resultId: stored.resultId,
          sourceEnvironmentId: hereId,
          sourceThreadId: stored.threadId,
          sourceLabel: label,
          repositoryKey: stored.repositoryKey,
          resultBranch: stored.resultBranch,
          tip: stored.tip,
          snapshot: stored.snapshot,
          status: stored.status,
          summary: stored.summary,
          attachmentId: preparedUpload.attachmentId,
        })
        .pipe(Effect.mapError(() => "the delegating host refused to land the result"));
      return yield* resultLocks.withLock(
        stored.resultId,
        Effect.gen(function* () {
          const fresh = yield* readStored(stored.resultId);
          if (Option.isNone(fresh)) {
            // A concurrent explicit delivery already cleaned up.
            return {
              resultId: stored.resultId,
              delivered: true,
              branch: landed.branch,
              error: null,
            };
          }
          if (
            automatic &&
            (fresh.value.lastError === EXPIRED_PENDING_MESSAGE ||
              entryAgeMs(fresh.value, DateTime.toEpochMillis(yield* DateTime.now)) >
                MAX_OUTBOX_AGE_MS)
          ) {
            return {
              resultId: stored.resultId,
              delivered: false,
              branch: null,
              error: EXPIRED_PENDING_MESSAGE,
            };
          }
          if (!samePackedResult(stored, fresh.value) || !(yield* stillLatestRun(fresh.value))) {
            // A newer result was packed while this snapshot was uploading; keep it pending.
            return {
              resultId: stored.resultId,
              delivered: false,
              branch: null,
              error: changedResultMessage(stored.resultId),
            };
          }
          yield* cleanupEntry(fresh.value, "delivered");
          return {
            resultId: stored.resultId,
            delivered: true,
            branch: landed.branch,
            error: null,
          };
        }),
      );
    });
    return yield* attempt.pipe(
      Effect.catch((message) =>
        Effect.gen(function* () {
          const text = typeof message === "string" ? message : errorText(message);
          yield* resultLocks.withLock(stored.resultId, recordFailureLocked(stored, text));
          return {
            resultId: stored.resultId,
            delivered: false,
            branch: null,
            error: text,
          };
        }),
      ),
    );
  });

  const deliver: ComputeService["Service"]["deliver"] = (resultId) =>
    deliverWithMode(resultId, false);

  const deliverDue = Effect.fn("ComputeService.deliverDue")(function* () {
    // Expire (back off) stale entries before choosing what is due, so an
    // automatic pass never delivers one the age bound has already flagged.
    yield* pruneExpired().pipe(Effect.ignoreCause({ log: true }));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = (yield* listStored()).filter(
      (entry) => entry.nextAttemptAt <= nowMs && entryAgeMs(entry, nowMs) <= MAX_OUTBOX_AGE_MS,
    );
    yield* Effect.forEach(due, (entry) => deliverWithMode(entry.resultId, true), { discard: true });
  });

  const terminalStatus = (status: string): ComputeResultStatus =>
    status === "failed" || status === "cancelled" || status === "interrupted"
      ? status
      : "completed";

  const assistantSummary = Effect.fn("ComputeService.assistantSummary")(function* (
    threadId: ThreadId,
  ) {
    if (Option.isNone(threadsSvc)) return Option.none<string>();
    return yield* threadsSvc.value
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["assistant"] })
      .pipe(
        Effect.map((records) => {
          const reply = records.messages
            .toReversed()
            .find((message) => message.text.trim() !== "")?.text;
          return reply === undefined ? Option.none<string>() : Option.some(reply);
        }),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
  });

  /**
   * Repacks a pending result when a later terminal run finished on its thread:
   * the reply and the worktree tip/bundle move together instead of freezing
   * the first turn's summary and commits. Caller holds resultLocks.
   */
  const refreshStoredResultLocked = Effect.fn("ComputeService.refreshStoredResult")(function* (
    stored: StoredEntry,
    latest: { readonly id: string; readonly status: ComputeResultStatus },
  ) {
    if (stored.sourceRunId === latest.id || Option.isNone(handoffGit)) return stored;
    const revision = (stored.revision ?? 0) + 1;
    // A pre-upgrade result may have reached its host before we tracked offers.
    const previousSnapshot =
      stored.offeredSnapshot ?? (stored.revision === undefined ? stored.snapshot : undefined);
    const summary = Option.getOrElse(
      yield* assistantSummary(ThreadIdValue.make(stored.threadId)),
      () => stored.summary,
    );
    const packed = yield* handoffGit.value
      .pack({
        cwd: stored.worktreePath,
        handoffId: `${stored.resultId}.revision.${revision}`,
        outDir: outboxDir,
        computeResult: { previousSnapshot },
      })
      .pipe(Effect.option);
    if (Option.isNone(packed)) {
      yield* Effect.logWarning("compute result refresh could not repack its worktree", {
        resultId: stored.resultId,
      });
      return stored;
    }
    const refreshedEmpty = yield* packedEmpty(
      stored.worktreePath,
      stored.baseCommit,
      packed.value.tip,
      packed.value.snapshot,
    );
    const { empty: _previousEmpty, ...storedWithoutEmpty } = stored;
    const refreshed: StoredEntry = {
      ...storedWithoutEmpty,
      ...(refreshedEmpty === undefined ? {} : { empty: refreshedEmpty }),
      revision,
      ...(stored.revision === undefined
        ? { firstPulledRevision: 0, offeredSnapshot: stored.snapshot }
        : {}),
      tip: packed.value.tip,
      snapshot: packed.value.snapshot,
      status: latest.status,
      summary: summary.slice(0, 100_000),
      bundlePath: packed.value.bundlePath,
      sourceRunId: latest.id,
      attempts: 0,
      lastError: null,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
      nextAttemptAt: 0,
    };
    if (!(yield* writeStored(refreshed))) return stored;
    if (refreshed.bundlePath !== stored.bundlePath) {
      yield* fileSystem.remove(stored.bundlePath, { force: true }).pipe(Effect.ignore);
    }
    return refreshed;
  });

  const refreshPendingResultLocked = Effect.fn("ComputeService.refreshPendingResult")(function* (
    current: StoredEntry,
  ) {
    const latest = yield* latestTerminalRun(ThreadIdValue.make(current.threadId));
    if (Option.isNone(latest)) {
      return current.sourceRunId === undefined || Option.isNone(threadsSvc)
        ? Option.some(current)
        : Option.none<StoredEntry>();
    }
    const refreshed = yield* refreshStoredResultLocked(current, latest.value);
    return refreshed.sourceRunId === latest.value.id
      ? Option.some(refreshed)
      : Option.none<StoredEntry>();
  });

  const prepareAndDeliver = Effect.fn("ComputeService.prepareAndDeliver")(function* (
    threadId: ThreadId,
    status: string,
  ) {
    if (Option.isNone(threadsSvc)) return;
    const record = yield* forkByThread(threadId);
    if (Option.isNone(record)) return;
    const existing = yield* readStored(record.value.computeId);
    if (Option.isSome(existing)) {
      yield* deliverWithMode(record.value.computeId, true);
      return;
    }
    const [summaryOpt, latest] = yield* Effect.all(
      [assistantSummary(threadId), latestTerminalRun(threadId)],
      { concurrency: 2 },
    );
    const summary = Option.getOrElse(summaryOpt, () => "(The compute task ended without a reply.)");
    yield* prepareResultForRecord(
      record.value,
      terminalStatus(status),
      summary,
      Option.isSome(latest) ? latest.value.id : undefined,
    ).pipe(
      Effect.andThen(deliverWithMode(record.value.computeId, true)),
      Effect.ignoreCause({ log: true }),
    );
  });

  const pullOutboxEntry: ComputeService["Service"]["pullOutboxEntry"] = Effect.fn(
    "ComputeService.pullOutboxEntry",
  )(function* (input) {
    return yield* resultLocks.withLock(
      input.resultId,
      Effect.gen(function* () {
        const storedOpt = yield* readStored(input.resultId);
        if (Option.isNone(storedOpt)) {
          return yield* Effect.fail(
            `No pending result ${input.resultId} in this machine's outbox.`,
          );
        }
        if (storedOpt.value.hostEnvironmentId !== input.hostEnvironmentId) {
          return yield* Effect.fail("This result was delegated to another environment.");
        }
        const refreshed = yield* refreshPendingResultLocked(storedOpt.value);
        if (Option.isNone(refreshed))
          return yield* Effect.fail(changedResultMessage(input.resultId));
        const stored = refreshed.value;
        const info = yield* fileSystem
          .stat(stored.bundlePath)
          .pipe(Effect.mapError(() => "The result bundle could not be read."));
        const bundleBytes = Number(info.size);
        const offset = input.offset ?? 0;
        if (offset > bundleBytes) {
          return yield* Effect.fail(
            `The pull offset ${offset} is past the end of result ${input.resultId}'s bundle (${bundleBytes} bytes).`,
          );
        }
        const maxBytes = Math.max(
          1,
          Math.min(input.maxBytes ?? MAX_COMPUTE_OUTBOX_PULL_BYTES, MAX_COMPUTE_OUTBOX_PULL_BYTES),
        );
        const length = Math.min(maxBytes, bundleBytes - offset);
        const chunk =
          length === 0
            ? new Uint8Array(0)
            : yield* Effect.scoped(
                Effect.gen(function* () {
                  const file = yield* fileSystem.open(stored.bundlePath, { flag: "r" });
                  const out = new Uint8Array(length);
                  let filled = 0;
                  while (filled < length) {
                    const bytes = yield* file.readAlloc(length - filled, {
                      position: BigInt(offset + filled),
                    });
                    if (Option.isNone(bytes) || bytes.value.byteLength === 0) break;
                    out.set(bytes.value, filled);
                    filled += bytes.value.byteLength;
                  }
                  return filled === length ? out : out.subarray(0, filled);
                }),
              ).pipe(Effect.mapError(() => "The result bundle could not be read."));
        const nextOffset = offset + chunk.byteLength;
        const complete = nextOffset >= bundleBytes;
        if (
          complete &&
          (stored.firstPulledRevision === undefined || stored.offeredSnapshot !== stored.snapshot)
        ) {
          const saved = yield* writeStored({
            ...stored,
            firstPulledRevision: stored.firstPulledRevision ?? stored.revision ?? 0,
            offeredSnapshot: stored.snapshot,
          });
          if (!saved) return yield* Effect.fail("Could not record the pull. Try again.");
        }
        return {
          resultId: stored.resultId,
          entry: wireEntry(stored),
          bundleBytes,
          offset,
          nextOffset,
          complete,
          chunkBase64: Base64.encode(chunk),
        };
      }),
    );
  });

  const ackOutboxEntry: ComputeService["Service"]["ackOutboxEntry"] = Effect.fn(
    "ComputeService.ackOutboxEntry",
  )(function* (input) {
    return yield* resultLocks.withLock(
      input.resultId,
      Effect.gen(function* () {
        const stored = yield* readStored(input.resultId);
        if (Option.isNone(stored)) return false;
        if (stored.value.hostEnvironmentId !== input.hostEnvironmentId) {
          return yield* Effect.fail("This result was delegated to another environment.");
        }
        if (
          !(yield* stillLatestRun(stored.value)) ||
          (input.snapshot !== undefined && input.snapshot !== stored.value.snapshot) ||
          (input.revision ?? stored.value.firstPulledRevision ?? 0) !== (stored.value.revision ?? 0)
        ) {
          return yield* Effect.fail(changedResultMessage(input.resultId));
        }
        yield* cleanupEntry(stored.value, "delivered").pipe(
          Effect.mapError((error) => (typeof error === "string" ? error : error.message)),
        );
        return true;
      }),
    );
  });

  /** A finished run that was never packed (crash, restart) is recovered here. */
  const sweepRecovered = Effect.fn("ComputeService.sweepRecovered")(function* () {
    if (Option.isNone(threadsSvc)) return;
    const names = yield* fileSystem
      .readDirectory(forksDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const records = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) => readFork(path.join(forksDir, name)),
      { concurrency: 4 },
    );
    for (const record of records.filter(Option.isSome)) {
      const resultId = record.value.computeId;
      const existing = yield* readStored(resultId);
      if (Option.isSome(existing)) {
        yield* deliverWithMode(resultId, true);
        continue;
      }
      const threadId = ThreadIdValue.make(record.value.threadId);
      const reads = yield* threadsSvc.value
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const latest = reads?.runs.at(-1);
      if (latest !== undefined && TERMINAL_RUN_STATUSES.has(latest.status)) {
        yield* prepareAndDeliver(threadId, latest.status);
      }
    }
  });

  const ORPHAN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

  const listForksDetailed = Effect.fn("ComputeService.listForksDetailed")(function* () {
    const names = yield* fileSystem
      .readDirectory(forksDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const pairs = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) =>
        Effect.gen(function* () {
          return { name, record: yield* readFork(path.join(forksDir, name)) };
        }),
      { concurrency: 4 },
    );
    return {
      records: pairs.flatMap((pair) =>
        Option.match(pair.record, {
          onNone: () => [],
          onSome: (record) => [record],
        }),
      ),
      unreadable: pairs.filter((pair) => Option.isNone(pair.record)).map((pair) => pair.name),
    };
  });

  /** Stored outbox entries plus the entry files that could not be read as entries. */
  const listStoredDetailed = Effect.fn("ComputeService.listStoredDetailed")(function* () {
    const names = yield* fileSystem
      .readDirectory(outboxDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const pairs = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) =>
        Effect.gen(function* () {
          const text = yield* readJson(path.join(outboxDir, name));
          const entry =
            text === null
              ? Option.none<StoredEntry>()
              : yield* decodeStored(text).pipe(Effect.option);
          return { name, entry };
        }),
      { concurrency: 4 },
    );
    return {
      entries: pairs
        .flatMap((pair) =>
          Option.match(pair.entry, {
            onNone: () => [],
            onSome: (entry) => [entry],
          }),
        )
        .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)),
      unreadable: pairs.filter((pair) => Option.isNone(pair.entry)).map((pair) => pair.name),
    };
  });

  const branchTip = Effect.fn("ComputeService.branchTip")(function* (
    repoRoot: string,
    branch: string,
  ) {
    const resolved = yield* gitText(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]).pipe(Effect.option);
    return Option.isSome(resolved) && resolved.value.trim() !== ""
      ? Option.some(resolved.value.trim())
      : Option.none<string>();
  });

  /**
   * Whether `tip` is still reachable from some ref other than `branch`
   * itself. `null` means git could not answer, which callers treat as
   * unknown (preserve), never as disposable.
   */
  const branchReachableElsewhere = Effect.fn("ComputeService.branchReachableElsewhere")(function* (
    repoRoot: string,
    branch: string,
    tip: string,
  ) {
    const listing = yield* gitText(repoRoot, ["branch", "-a", "--contains", tip]).pipe(
      Effect.option,
    );
    if (Option.isNone(listing)) return null;
    return (
      listing.value
        .split("\n")
        .map((line) => line.trim().replace(/^[*+]\s*/, ""))
        .filter((line) => line !== "" && line !== branch).length > 0
    );
  });

  /** Whether the worktree has uncommitted or untracked changes (the marker file aside); `null` = unknown. */
  const worktreeDirty = Effect.fn("ComputeService.worktreeDirty")(function* (worktreePath: string) {
    const status = yield* gitText(worktreePath, ["status", "--porcelain"]).pipe(Effect.option);
    if (Option.isNone(status)) return null;
    return status.value
      .split("\n")
      .filter((line) => line.trim() !== "")
      .some((line) => line.slice(3).trim() !== ".tess-compute-worktree");
  });

  /** Branches checked out in any worktree of the repo; `null` = unknown. */
  const checkedOutBranches = Effect.fn("ComputeService.checkedOutBranches")(function* (
    repoRoot: string,
  ) {
    const listing = yield* gitText(repoRoot, ["worktree", "list", "--porcelain"]).pipe(
      Effect.option,
    );
    if (Option.isNone(listing)) return null;
    const branches = new Set<string>();
    for (const line of listing.value.split("\n")) {
      if (line.startsWith("branch refs/heads/")) {
        branches.add(line.slice("branch refs/heads/".length).trim());
      }
    }
    return branches;
  });

  const sweepOrphansReport: ComputeService["Service"]["sweepOrphansReport"] = Effect.fn(
    "ComputeService.sweepOrphansReport",
  )(function* () {
    const removed: Array<string> = [];
    const skipped: Array<ComputeJanitorItem> = [];
    const errors: Array<ComputeJanitorItem> = [];
    const skip = (id: string, reason: string) => {
      skipped.push({ id, reason });
    };
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const { records, unreadable: unreadableForks } = yield* listForksDetailed();
    const { entries: storedEntries, unreadable: unreadableEntries } = yield* listStoredDetailed();
    const storedByResultId = new Map(storedEntries.map((entry) => [entry.resultId, entry]));
    const ageOf = (iso: string) => {
      const parsed = DateTime.make(iso);
      return Option.isSome(parsed) ? nowMs - DateTime.toEpochMillis(parsed.value) : null;
    };
    for (const record of records) {
      if (!record.branch.startsWith("compute/")) continue;
      const ageMs = ageOf(record.createdAt);
      if (ageMs === null) {
        skip(record.computeId, "created-at-unparseable");
        continue;
      }
      if (ageMs < ORPHAN_AGE_MS) continue;
      // A pending (or unreadable) outbox entry is an unacknowledged result:
      // the host may be disconnected, but the work must survive for delivery.
      if (yield* pathExists(outboxEntryPath(record.computeId))) {
        skip(
          record.computeId,
          storedByResultId.has(record.computeId)
            ? "pending-outbox-entry"
            : "outbox-entry-unreadable",
        );
        continue;
      }
      // Unknown thread state preserves the fork: a failed read, no service,
      // or no runs at all must never be mistaken for "finished".
      if (Option.isNone(threadsSvc)) {
        skip(record.computeId, "thread-state-unknown");
        continue;
      }
      const reads = yield* threadsSvc.value
        .getThreadRecords(ThreadIdValue.make(record.threadId), ["runs"])
        .pipe(Effect.option);
      const latest =
        Option.isSome(reads) && reads.value.runs.length > 0 ? reads.value.runs.at(-1) : undefined;
      if (latest === undefined) {
        skip(record.computeId, "thread-state-unknown");
        continue;
      }
      if (!TERMINAL_RUN_STATUSES.has(latest.status)) {
        skip(record.computeId, "run-not-terminal");
        continue;
      }
      if (Option.isNone(handoffGit) || Option.isNone(vcsSvc)) {
        skip(record.computeId, "git-unavailable");
        continue;
      }
      const git = handoffGit.value;
      const worktreeExists = yield* pathExists(record.worktreePath);
      if (worktreeExists) {
        if (record.worktreePath === record.repoRoot) {
          skip(record.computeId, "worktree-path-unsafe");
          continue;
        }
        // Only a worktree still carrying our exact marker is ours to remove;
        // a missing marker means someone else's folder now sits at this path.
        const marker = yield* fileSystem
          .readFileString(path.join(record.worktreePath, ".tess-compute-worktree"))
          .pipe(Effect.orElseSucceed(() => null));
        if (marker === null || marker.trim() !== record.computeId) {
          skip(record.computeId, "worktree-unmarked");
          continue;
        }
        const dirty = yield* worktreeDirty(record.worktreePath);
        if (dirty === null) {
          skip(record.computeId, "worktree-state-unknown");
          continue;
        }
        if (dirty) {
          skip(record.computeId, "worktree-dirty");
          continue;
        }
      }
      const tip = yield* branchTip(record.repoRoot, record.branch);
      if (!worktreeExists && Option.isNone(tip)) {
        // Both are already gone; only the stale record remains to reclaim.
        yield* removeFork(record.computeId);
        removed.push(record.computeId);
        continue;
      }
      if (Option.isNone(tip)) {
        skip(record.computeId, "branch-state-unknown");
        continue;
      }
      // Commits past the base that exist nowhere else are the only copy of
      // the work; deleting the branch would destroy them unsaved.
      if (tip.value !== record.baseCommit) {
        const reachable = yield* branchReachableElsewhere(
          record.repoRoot,
          record.branch,
          tip.value,
        );
        if (reachable === null) {
          skip(record.computeId, "branch-state-unknown");
          continue;
        }
        if (!reachable) {
          skip(record.computeId, "branch-has-unique-commits");
          continue;
        }
      }
      const removal = yield* git
        .removeComputeWorktree({
          repoRoot: record.repoRoot,
          worktreePath: record.worktreePath,
          branch: record.branch,
          expectedTip: tip.value,
          expectedMarker: record.computeId,
        })
        .pipe(Effect.result);
      if (Result.isFailure(removal)) {
        // Keep the fork record: it is the only pointer a later sweep has.
        errors.push({ id: record.computeId, reason: errorText(removal.failure) });
        continue;
      }
      const stillThere =
        (yield* pathExists(record.worktreePath)) ||
        Option.isSome(yield* branchTip(record.repoRoot, record.branch));
      if (stillThere) {
        errors.push({ id: record.computeId, reason: "removal-incomplete" });
        continue;
      }
      yield* removeFork(record.computeId);
      removed.push(record.computeId);
    }
    // Stray compute branches (no fork record). An unreadable fork record
    // could belong to any of them, so that pass waits until records parse.
    if (unreadableForks.length > 0) {
      errors.push({ id: "compute-fork-records", reason: "fork-records-unreadable" });
    } else if (Option.isNone(handoffGit) || Option.isNone(vcsSvc)) {
      skip("compute-branches", "git-unavailable");
    } else {
      const git = handoffGit.value;
      const knownBranches = new Set([
        ...records.map((record) => record.branch),
        ...storedEntries.map((entry) => entry.branch),
      ]);
      const repos = [...new Set(records.map((record) => record.repoRoot))];
      for (const repoRoot of repos) {
        const listed = yield* git.listComputeBranches(repoRoot).pipe(Effect.result);
        if (Result.isFailure(listed)) {
          errors.push({ id: repoRoot, reason: errorText(listed.failure) });
          continue;
        }
        const checkedOut = yield* checkedOutBranches(repoRoot);
        for (const branch of listed.success) {
          if (knownBranches.has(branch.branch)) continue;
          if (nowMs - branch.createdAtMs < ORPHAN_AGE_MS) continue;
          if (checkedOut === null) {
            skip(branch.branch, "branch-state-unknown");
            continue;
          }
          if (checkedOut.has(branch.branch)) {
            skip(branch.branch, "branch-checked-out");
            continue;
          }
          const tip = yield* branchTip(repoRoot, branch.branch);
          if (Option.isNone(tip)) {
            skip(branch.branch, "branch-state-unknown");
            continue;
          }
          const reachable = yield* branchReachableElsewhere(repoRoot, branch.branch, tip.value);
          if (reachable === null) {
            skip(branch.branch, "branch-state-unknown");
            continue;
          }
          if (!reachable) {
            skip(branch.branch, "branch-has-unique-commits");
            continue;
          }
          const removal = yield* git
            .removeComputeWorktree({
              repoRoot,
              worktreePath: path.join(repoRoot, ".tess-compute-missing-worktree"),
              branch: branch.branch,
              expectedTip: tip.value,
            })
            .pipe(Effect.result);
          if (Result.isFailure(removal)) {
            errors.push({ id: branch.branch, reason: errorText(removal.failure) });
            continue;
          }
          if (Option.isSome(yield* branchTip(repoRoot, branch.branch))) {
            errors.push({ id: branch.branch, reason: "removal-incomplete" });
            continue;
          }
          removed.push(branch.branch);
        }
      }
    }
    // Bundles no pending entry references. An unreadable entry may reference
    // any of them, so the pass waits until entries parse again.
    if (unreadableEntries.length > 0) {
      errors.push({ id: "compute-outbox-bundles", reason: "outbox-entries-unreadable" });
    } else {
      const referencedBundles = new Set(storedEntries.map((entry) => entry.bundlePath));
      const bundleNames = yield* fileSystem
        .readDirectory(outboxDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of bundleNames.filter((candidate) => candidate.endsWith(".bundle"))) {
        const bundlePath = path.join(outboxDir, name);
        if (referencedBundles.has(bundlePath)) continue;
        const info = yield* fileSystem.stat(bundlePath).pipe(Effect.option);
        if (Option.isNone(info)) {
          skip(name, "bundle-state-unknown");
          continue;
        }
        const mtimeMs = Option.match(info.value.mtime, {
          onNone: () => nowMs,
          onSome: (mtime) => mtime.getTime(),
        });
        if (nowMs - mtimeMs < ORPHAN_AGE_MS) continue;
        const removal = yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.result);
        if (Result.isFailure(removal)) {
          errors.push({ id: name, reason: errorText(removal.failure) });
          continue;
        }
        if (yield* pathExists(bundlePath)) {
          errors.push({ id: name, reason: "removal-incomplete" });
          continue;
        }
        removed.push(name);
      }
    }
    if (removed.length > 0 || skipped.length > 0 || errors.length > 0) {
      yield* Effect.logWarning("compute janitor removed orphans", { removed, skipped, errors });
    }
    return { removed, skipped, errors };
  });

  const sweepOrphans: ComputeService["Service"]["sweepOrphans"] = Effect.fn(
    "ComputeService.sweepOrphans",
  )(function* () {
    return (yield* sweepOrphansReport()).removed;
  });

  const start_: ComputeService["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        yield* pruneExpired().pipe(Effect.ignoreCause({ log: true }));
        yield* sweepRecovered().pipe(Effect.ignoreCause({ log: true }));
        yield* sweepOrphans().pipe(Effect.ignoreCause({ log: true }));
        yield* deliverDue().pipe(Effect.ignoreCause({ log: true }));
        const lastJanitor = yield* Ref.make(DateTime.toEpochMillis(yield* DateTime.now));
        yield* Stream.merge(
          Option.isSome(threadsSvc)
            ? threadsSvc.value.streamDomainEvents.pipe(
                Stream.filterMap((event) =>
                  event.type === "run.updated" &&
                  ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                    event.payload.status,
                  )
                    ? Result.succeed({ threadId: event.threadId, status: event.payload.status })
                    : Result.failVoid,
                ),
              )
            : Stream.empty,
          Stream.tick("30 seconds").pipe(Stream.map(() => null)),
        ).pipe(
          Stream.runForEach((event) =>
            event === null
              ? Effect.gen(function* () {
                  yield* deliverDue();
                  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                  if (nowMs - (yield* Ref.get(lastJanitor)) > 24 * 60 * 60 * 1000) {
                    yield* Ref.set(lastJanitor, nowMs);
                    yield* sweepOrphans();
                  }
                })
              : prepareAndDeliver(event.threadId, event.status),
          ),
          Effect.ignoreCause({ log: true }),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ComputeService.of({
    registerFork,
    registerDelegation,
    delegationById,
    forkByThread,
    forkById,
    removeFork,
    landed,
    deleteLanded,
    recordLanded,
    landOnHost,
    prepareResult,
    listOutbox,
    pullOutboxEntry,
    ackOutboxEntry,
    deliver,
    discard,
    sweepOrphans,
    sweepOrphansReport,
    start_,
  });
});

export const layer = Layer.effect(ComputeService, make());
export const layerWithThreads = (reader: ComputeThreads) =>
  Layer.effect(ComputeService, make(reader));
