import {
  type ComputeLandedResult,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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
});
export type DelegatedComputeRecord = typeof DelegatedComputeRecord.Type;

const decodeDelegationJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DelegatedComputeRecord),
);
const encodeDelegationJson = Schema.encodeEffect(Schema.fromJsonString(DelegatedComputeRecord));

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
     * age bound with no live job. Returns what it removed; never touches a
     * worktree that is not marked ours.
     */
    readonly sweepOrphans: () => Effect.Effect<ReadonlyArray<string>>;
    /** Watches forked threads: prepares and delivers results as runs end. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/ComputeService") {}

const make = Effect.gen(function* () {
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

  const landOnHost: ComputeService["Service"]["landOnHost"] = Effect.fn(
    "ComputeService.landOnHost",
  )(function* (input) {
    if (Option.isNone(handoffGit)) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "land",
        detail: "Landing a compute result is not available on this machine.",
      });
    }
    const landedResult = yield* handoffGit.value.landBundle({
      repoRoot: input.repoRoot,
      bundlePath: input.bundlePath,
      branch: input.branch,
      tip: input.tip,
      snapshot: input.snapshot,
    });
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
  });

  const threadsSvc = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const forwardingSvc = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const linksSvc = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const httpSvc = yield* Effect.serviceOption(HttpClient.HttpClient);
  const identitiesSvc = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );
  const hereSvc = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);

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
  });
  type StoredEntry = typeof storedEntrySchema.Type;
  const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(storedEntrySchema));
  const encodeStored = Schema.encodeEffect(Schema.fromJsonString(storedEntrySchema));
  const wireEntry = (stored: StoredEntry): ComputeOutboxEntry => {
    const { bundlePath: _bundlePath, nextAttemptAt: _next, ...entry } = stored;
    return entry;
  };

  const readStored = Effect.fn("ComputeService.readStored")(function* (resultId: string) {
    const text = yield* readJson(outboxEntryPath(resultId));
    if (text === null) return Option.none<StoredEntry>();
    return yield* decodeStored(text).pipe(Effect.option);
  });

  const writeStored = Effect.fn("ComputeService.writeStored")(function* (stored: StoredEntry) {
    yield* fileSystem
      .makeDirectory(outboxDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(
        outboxEntryPath(stored.resultId),
        `${yield* encodeStored(stored).pipe(Effect.orElseSucceed(() => "{}"))}\n`,
      )
      .pipe(Effect.ignore);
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

  /** Entries past the age cap expire with a tombstone, never silently. */
  const pruneExpired = Effect.fn("ComputeService.pruneExpired")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    for (const entry of yield* listStored()) {
      const createdMs = DateTime.toEpochMillis(
        Option.getOrElse(DateTime.make(entry.createdAt), () => now),
      );
      if (nowMs - createdMs > MAX_OUTBOX_AGE_MS) {
        yield* cleanupEntryForPrune(entry);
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

  const cleanupEntryForPrune = Effect.fn("ComputeService.cleanupEntryForPrune")(function* (
    entry: StoredEntry,
  ) {
    yield* cleanupEntry(entry);
    yield* writeTombstone(entry.resultId, "expired");
  });

  const prepareResult: ComputeService["Service"]["prepareResult"] = Effect.fn(
    "ComputeService.prepareResult",
  )(function* (record, status, summary) {
    const existing = yield* readStored(record.computeId);
    if (Option.isSome(existing)) return wireEntry(existing.value);
    if (Option.isNone(handoffGit)) {
      return yield* new HandoffGit.HandoffGitStepError({
        step: "pack",
        detail: "Packing a compute result is not available on this machine.",
      });
    }
    yield* pruneExpired();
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
    });
    const repositoryKey = Option.isSome(identitiesSvc)
      ? ((yield* identitiesSvc.value
          .resolve(record.repoRoot)
          .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey ?? null)
      : null;
    const now = DateTime.formatIso(yield* DateTime.now);
    const stored: StoredEntry = {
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
      createdAt: now,
      updatedAt: now,
      bundlePath: packed.bundlePath,
      nextAttemptAt: 0,
    };
    yield* writeStored(stored);
    return wireEntry(stored);
  });

  const listOutbox: ComputeService["Service"]["listOutbox"] = Effect.fn(
    "ComputeService.listOutbox",
  )(function* () {
    return (yield* listStored()).map(wireEntry);
  });

  /** After the host's ack (or an explicit discard): worktree, branch, entry, record. */
  const cleanupEntry = Effect.fn("ComputeService.cleanupEntry")(function* (stored: StoredEntry) {
    if (Option.isSome(handoffGit)) {
      const record = yield* forkById(stored.resultId);
      const repoRoot = Option.isSome(record) ? record.value.repoRoot : stored.worktreePath;
      yield* handoffGit.value
        .removeComputeWorktree({
          repoRoot,
          worktreePath: stored.worktreePath,
          branch: stored.branch,
        })
        .pipe(Effect.ignore);
    }
    yield* fileSystem.remove(stored.bundlePath, { force: true }).pipe(Effect.ignore);
    yield* fileSystem.remove(outboxEntryPath(stored.resultId), { force: true }).pipe(Effect.ignore);
    yield* removeFork(stored.resultId);
  });

  const discard: ComputeService["Service"]["discard"] = Effect.fn("ComputeService.discard")(
    function* (resultId) {
      const stored = yield* readStored(resultId);
      if (Option.isNone(stored)) return false;
      yield* cleanupEntry(stored.value);
      yield* writeTombstone(resultId, "discarded");
      return true;
    },
  );

  const backoffMs = (attempts: number) =>
    Math.min(30 * 60_000, 30_000 * 2 ** Math.min(attempts, 10));

  const deliver: ComputeService["Service"]["deliver"] = Effect.fn("ComputeService.deliver")(
    function* (resultId) {
      const storedOpt = yield* readStored(resultId);
      if (Option.isNone(storedOpt)) {
        const tombstone = yield* readTombstone(resultId);
        return {
          resultId,
          delivered: false,
          branch: null,
          error:
            Option.isSome(tombstone) && tombstone.value.kind === "discarded"
              ? `Discarded result ${resultId} in this machine's outbox.`
              : Option.isSome(tombstone)
                ? `Expired result ${resultId} in this machine's outbox.`
                : `No pending result ${resultId} in this machine's outbox.`,
        };
      }
      const stored = storedOpt.value;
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
        const bundleBytes = Number(
          (yield* fileSystem
            .stat(stored.bundlePath)
            .pipe(Effect.mapError((error) => error.message))).size,
        );
        const prepared = yield* forwarding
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
        const bytes = yield* fileSystem
          .readFile(stored.bundlePath)
          .pipe(Effect.mapError(() => "The result bundle could not be read."));
        const response = yield* httpClient
          .execute(
            HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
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
            attachmentId: prepared.attachmentId,
          })
          .pipe(Effect.mapError(() => "the delegating host refused to land the result"));
        yield* cleanupEntry(stored);
        return { resultId: stored.resultId, delivered: true, branch: landed.branch, error: null };
      });
      return yield* attempt.pipe(
        Effect.catch((message) =>
          Effect.gen(function* () {
            const text = typeof message === "string" ? message : "Delivery failed.";
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            yield* writeStored({
              ...stored,
              attempts: stored.attempts + 1,
              lastError: text,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
              nextAttemptAt: nowMs + backoffMs(stored.attempts),
            });
            return {
              resultId: stored.resultId,
              delivered: false,
              branch: null,
              error: text,
            };
          }),
        ),
      );
    },
  );

  const deliverDue = Effect.fn("ComputeService.deliverDue")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = (yield* listStored()).filter((entry) => entry.nextAttemptAt <= nowMs);
    yield* Effect.forEach(due, (entry) => deliver(entry.resultId), { discard: true });
  });

  const terminalStatus = (status: string): ComputeResultStatus =>
    status === "failed" || status === "cancelled" || status === "interrupted"
      ? status
      : "completed";

  const prepareAndDeliver = Effect.fn("ComputeService.prepareAndDeliver")(function* (
    threadId: ThreadId,
    status: string,
  ) {
    if (Option.isNone(threadsSvc)) return;
    const record = yield* forkByThread(threadId);
    if (Option.isNone(record)) return;
    const existing = yield* readStored(record.value.computeId);
    if (Option.isSome(existing)) {
      yield* deliver(record.value.computeId);
      return;
    }
    const summary = yield* threadsSvc.value
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["assistant"] })
      .pipe(
        Effect.map(
          (records) =>
            records.messages.toReversed().find((message) => message.text.trim() !== "")?.text ??
            "(The compute task ended without a reply.)",
        ),
        Effect.orElseSucceed(() => "(The compute task ended without a reply.)"),
      );
    yield* prepareResult(record.value, terminalStatus(status), summary).pipe(
      Effect.andThen(deliver(record.value.computeId)),
      Effect.ignoreCause({ log: true }),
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
        yield* deliver(resultId);
        continue;
      }
      const threadId = ThreadIdValue.make(record.value.threadId);
      const reads = yield* threadsSvc.value
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const latest = reads?.runs.at(-1);
      if (
        latest !== undefined &&
        ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(latest.status)
      ) {
        yield* prepareAndDeliver(threadId, latest.status);
      }
    }
  });

  const ORPHAN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

  const listForks = Effect.fn("ComputeService.listForks")(function* () {
    const names = yield* fileSystem
      .readDirectory(forksDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const records = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) => readFork(path.join(forksDir, name)),
      { concurrency: 4 },
    );
    return records.filter(Option.isSome).map((record) => record.value);
  });

  const sweepOrphans: ComputeService["Service"]["sweepOrphans"] = Effect.fn(
    "ComputeService.sweepOrphans",
  )(function* () {
    const removed: Array<string> = [];
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const records = yield* listForks();
    const ageOf = (iso: string) => {
      const parsed = DateTime.make(iso);
      return Option.isSome(parsed) ? nowMs - DateTime.toEpochMillis(parsed.value) : 0;
    };
    for (const record of records) {
      if (!record.branch.startsWith("compute/")) continue;
      if (ageOf(record.createdAt) < ORPHAN_AGE_MS) continue;
      const entry = yield* readStored(record.computeId);
      if (Option.isSome(entry)) continue;
      if (Option.isSome(threadsSvc)) {
        const reads = yield* threadsSvc.value
          .getThreadRecords(ThreadIdValue.make(record.threadId), ["runs"])
          .pipe(Effect.option);
        const latest =
          Option.isSome(reads) && reads.value.runs.length > 0 ? reads.value.runs.at(-1) : undefined;
        if (
          latest !== undefined &&
          !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
            latest.status,
          )
        ) {
          continue;
        }
      }
      const marker = yield* fileSystem
        .readFileString(path.join(record.worktreePath, ".tess-compute-worktree"))
        .pipe(Effect.orElseSucceed(() => null));
      if (marker !== null && marker.trim() !== record.computeId) continue;
      if (Option.isSome(handoffGit)) {
        yield* handoffGit.value
          .removeComputeWorktree({
            repoRoot: record.repoRoot,
            worktreePath: record.worktreePath,
            branch: record.branch,
          })
          .pipe(Effect.ignore);
      }
      yield* removeFork(record.computeId);
      removed.push(record.computeId);
    }
    if (Option.isSome(handoffGit)) {
      const knownBranches = new Set(records.map((record) => record.branch));
      const repos = [...new Set(records.map((record) => record.repoRoot))];
      for (const repoRoot of repos) {
        const branches = yield* handoffGit.value
          .listComputeBranches(repoRoot)
          .pipe(
            Effect.orElseSucceed((): ReadonlyArray<{ branch: string; createdAtMs: number }> => []),
          );
        for (const branch of branches) {
          if (knownBranches.has(branch.branch)) continue;
          if (nowMs - branch.createdAtMs < ORPHAN_AGE_MS) continue;
          yield* handoffGit.value
            .removeComputeWorktree({
              repoRoot,
              worktreePath: path.join(repoRoot, ".tess-compute-missing-worktree"),
              branch: branch.branch,
            })
            .pipe(Effect.ignore);
          removed.push(branch.branch);
        }
      }
    }
    const referencedBundles = new Set((yield* listStored()).map((entry) => entry.bundlePath));
    const bundleNames = yield* fileSystem
      .readDirectory(outboxDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of bundleNames.filter((candidate) => candidate.endsWith(".bundle"))) {
      const bundlePath = path.join(outboxDir, name);
      if (referencedBundles.has(bundlePath)) continue;
      const info = yield* fileSystem.stat(bundlePath).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const mtimeMs = Option.match(info.value.mtime, {
        onNone: () => nowMs,
        onSome: (mtime) => mtime.getTime(),
      });
      if (nowMs - mtimeMs < ORPHAN_AGE_MS) continue;
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      removed.push(name);
    }
    if (removed.length > 0) {
      yield* Effect.logWarning("compute janitor removed orphans", { removed });
    }
    return removed;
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
    deliver,
    discard,
    sweepOrphans,
    start_,
  });
});

export const layer = Layer.effect(ComputeService, make);
