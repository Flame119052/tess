import { type ComputeLandedResult, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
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

const decodeLandedJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resultId: Schema.String,
      branch: Schema.String,
      tip: Schema.String,
      snapshot: Schema.String,
      status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
      summary: Schema.String,
      landedAt: Schema.String,
    }),
  ),
);

/** Files name themselves after the id; anything odd in one is flattened away. */
const fileStem = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128);

export class ComputeService extends Context.Service<
  ComputeService,
  {
    /** Records a forked task's worktree. Idempotent on `computeId`. */
    readonly registerFork: (record: ComputeForkRecord) => Effect.Effect<void>;
    readonly forkByThread: (threadId: ThreadId) => Effect.Effect<Option.Option<ComputeForkRecord>>;
    readonly forkById: (computeId: string) => Effect.Effect<Option.Option<ComputeForkRecord>>;
    /** Forgets a fork after its result landed (or was discarded by its user). */
    readonly removeFork: (computeId: string) => Effect.Effect<void>;
    /** The host-side record of a landed result, when this machine landed it. */
    readonly landed: (resultId: string) => Effect.Effect<Option.Option<ComputeLandedResult>>;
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
    }) => Effect.Effect<
      { readonly branch: string; readonly alreadyLanded: boolean },
      HandoffGit.HandoffGitError
    >;
  }
>()("t3/peer/ComputeService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const forksDir = path.join(config.stateDir, "compute", "forks");
  const landedDir = path.join(config.stateDir, "compute", "landed");
  const forkPath = (computeId: string) => path.join(forksDir, `${fileStem(computeId)}.json`);
  const landedPath = (resultId: string) => path.join(landedDir, `${fileStem(resultId)}.json`);

  const readJson = (target: string) =>
    fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => null));

  const registerFork: ComputeService["Service"]["registerFork"] = Effect.fn(
    "ComputeService.registerFork",
  )(function* (record) {
    yield* fileSystem
      .makeDirectory(forksDir, { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* fileSystem
      .writeFileString(forkPath(record.computeId), `${JSON.stringify(record)}\n`)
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
      .writeFileString(landedPath(record.resultId), `${JSON.stringify(record)}\n`)
      .pipe(Effect.ignore);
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
      tip: input.tip,
      snapshot: input.snapshot,
      status: input.status,
      summary: input.summary,
      landedAt: DateTime.formatIso(yield* DateTime.now),
    });
    return landedResult;
  });

  return ComputeService.of({
    registerFork,
    forkByThread,
    forkById,
    removeFork,
    landed,
    recordLanded,
    landOnHost,
  });
});

export const layer = Layer.effect(ComputeService, make);
