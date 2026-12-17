// oxlint-disable-next-line effecttsgo/node-builtin-import -- the stale-bundle fixture backdates a file's mtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ComputeService from "./ComputeService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

// The janitor removes only marked compute leftovers past the age bound with
// no live job: a live fork and a user's own worktree survive it.

const orphanThreadId = ThreadId.make("thread:orphan");
const liveThreadId = ThreadId.make("thread:live");
const dirtyThreadId = ThreadId.make("thread:dirty");
const unmarkedThreadId = ThreadId.make("thread:unmarked");
const pendingThreadId = ThreadId.make("thread:pending");
const unknownThreadId = ThreadId.make("thread:unknown");
const aheadThreadId = ThreadId.make("thread:ahead");

const sh = (cwd: string, args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ComputeJanitor.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          ...extraEnv,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

const worktreeCount = (repo: string) =>
  sh(repo, ["worktree", "list", "--porcelain"]).pipe(
    Effect.map((out) => out.split("\n").filter((line) => line.startsWith("worktree ")).length),
  );

const branchExists = (repo: string, branch: string) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ComputeJanitor.test",
        command: "git",
        cwd: repo,
        args: ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      }),
    ),
    Effect.option,
    Effect.map((result) => Option.isSome(result)),
  );

it.effect("janitor removes old orphans and leaves live and foreign worktrees alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-janitor-" });
      const origin = path.join(root, "origin.git");
      const seed = path.join(root, "seed");
      yield* fileSystem.makeDirectory(seed);
      yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
      yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
      yield* sh(seed, ["add", "."]);
      yield* sh(seed, ["commit", "--quiet", "-m", "base"], {
        GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
      });
      const baseSha = yield* sh(seed, ["rev-parse", "HEAD"]);
      yield* sh(seed, ["remote", "add", "origin", origin]);
      yield* sh(seed, ["push", "--quiet", "origin", "main"]);
      const box = path.join(root, "box");
      const host = path.join(root, "host");
      yield* sh(root, ["clone", "--quiet", origin, box]);
      yield* sh(root, ["clone", "--quiet", origin, host]);
      yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
      yield* sh(host, ["commit", "--quiet", "-am", "base v2"]);
      const outDir = path.join(root, "out");
      yield* fileSystem.makeDirectory(outDir);

      const gitLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer).pipe(
        Layer.provideMerge(VcsProcess.layer),
        Layer.provideMerge(HandoffGit.layer),
      );
      const git = yield* HandoffGit.HandoffGit.pipe(Effect.provide(gitLayer));
      const packed = yield* git.packCommit({ cwd: host, name: "base", outDir });

      const fork = (name: string, branch: string) =>
        Effect.gen(function* () {
          const worktreePath = path.join(root, name);
          yield* git.applyCommit({
            repoRoot: box,
            worktreePath,
            branch,
            bundlePath: packed.bundlePath,
            tip: packed.tip,
            baseRemoteUrl: packed.baseRemoteUrl,
          });
          yield* fileSystem.writeFileString(
            path.join(worktreePath, ".tess-compute-worktree"),
            `${branch.split("/")[1]}\n`,
          );
          return worktreePath;
        });

      const orphanWt = yield* fork("wt-orphan", "compute/orphan1");
      const liveWt = yield* fork("wt-live", "compute/live1");
      // Finished but dirty: uncommitted edits must survive the janitor.
      const dirtyWt = yield* fork("wt-dirty", "compute/dirty1");
      yield* fileSystem.writeFileString(path.join(dirtyWt, "app.ts"), "export const v = 99;\n");
      // Finished and clean, but the marker is gone: not proven ours any more.
      const unmarkedWt = yield* fork("wt-unmarked", "compute/unmarked1");
      yield* fileSystem.remove(path.join(unmarkedWt, ".tess-compute-worktree"));
      // Finished with a committed change, its result still pending delivery.
      const pendingWt = yield* fork("wt-pending", "compute/pending1");
      yield* fileSystem.writeFileString(path.join(pendingWt, "app.ts"), "export const v = 4;\n");
      yield* sh(pendingWt, ["commit", "--quiet", "-am", "pending v4"]);
      // Finished and clean, but its branch holds a commit found nowhere else.
      const aheadWt = yield* fork("wt-ahead", "compute/ahead1");
      yield* fileSystem.writeFileString(path.join(aheadWt, "app.ts"), "export const v = 5;\n");
      yield* sh(aheadWt, ["commit", "--quiet", "-am", "ahead v5"]);
      // Its thread record cannot be read at sweep time.
      const unknownWt = yield* fork("wt-unknown", "compute/unknown1");
      // A stray compute branch whose only commit exists nowhere else: the
      // worktree is gone, but the branch is still the only copy of the work.
      const uniqueWt = path.join(root, "wt-unique");
      yield* sh(box, ["worktree", "add", "-b", "compute/unique1", uniqueWt, baseSha]);
      yield* fileSystem.writeFileString(path.join(uniqueWt, "unique.ts"), "export const u = 1;\n");
      yield* sh(uniqueWt, ["add", "."]);
      yield* sh(uniqueWt, ["commit", "--quiet", "-m", "unique commits"], {
        GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
      });
      yield* sh(box, ["worktree", "remove", "--force", uniqueWt]);
      // A user's own worktree: no fork record, no marker, ordinary branch.
      const userWt = path.join(root, "wt-user");
      yield* sh(box, ["worktree", "add", "-b", "feature/keep", userWt]);
      // A stray compute branch with no record at all.
      yield* sh(box, ["branch", "compute/stray1", baseSha]);

      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-compute-janitor-",
      }).pipe(Layer.provide(NodeServices.layer));
      const worker = ComputeService.layerWithThreads({
        streamDomainEvents: Stream.empty,
        getThreadRecords: (threadId) =>
          threadId === unknownThreadId
            ? (Effect.fail("thread service unavailable") as never)
            : (Effect.succeed({
                thread: { id: threadId, providerInstanceId: ProviderInstanceId.make("codex") },
                runs:
                  threadId === liveThreadId ? [{ status: "running" }] : [{ status: "completed" }],
                messages: [],
              }) as never),
      });
      const base = Layer.mergeAll(configLayer, NodeServices.layer, NodeCrypto.layer).pipe(
        Layer.provideMerge(VcsProcess.layer),
      );
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const ctx = yield* Layer.build(Layer.mergeAll(withGit, worker.pipe(Layer.provide(withGit))));
      const compute = Context.get(ctx, ComputeService.ComputeService);
      const record = (
        computeId: string,
        threadId: ThreadId,
        worktreePath: string,
      ): ComputeService.ComputeForkRecord => ({
        computeId,
        threadId: String(threadId),
        projectId: "project:box",
        repoRoot: box,
        worktreePath,
        branch: `compute/${computeId}`,
        baseCommit: packed.tip,
        baseBranch: "main",
        hostEnvironmentId: "environment-host",
        hostThreadId: "thread:host-parent",
        resultBranch: `remote/host/${computeId}`,
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      yield* compute.registerFork(record("orphan1", orphanThreadId, orphanWt));
      yield* compute.registerFork(record("live1", liveThreadId, liveWt));
      yield* compute.registerFork(record("dirty1", dirtyThreadId, dirtyWt));
      yield* compute.registerFork(record("unmarked1", unmarkedThreadId, unmarkedWt));
      yield* compute.registerFork(record("pending1", pendingThreadId, pendingWt));
      yield* compute.registerFork(record("ahead1", aheadThreadId, aheadWt));
      yield* compute.registerFork(record("unknown1", unknownThreadId, unknownWt));

      // An unreferenced bundle backdated past the bound.
      const stateDir = Context.get(ctx, ServerConfig.ServerConfig).stateDir;
      const staleBundle = path.join(stateDir, "compute", "outbox", "stale.bundle");
      yield* fileSystem.makeDirectory(path.join(stateDir, "compute", "outbox"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(staleBundle, "stale");
      yield* Effect.promise(() => NodeFSP.utimes(staleBundle, 0, 0));

      // A pending (never delivered or acknowledged) result: its entry and
      // bundle are old, but the host may simply be disconnected.
      const outboxDir = path.join(stateDir, "compute", "outbox");
      const pendingBundle = path.join(outboxDir, "pending1.bundle");
      yield* fileSystem.writeFileString(pendingBundle, "pending bundle");
      yield* Effect.promise(() => NodeFSP.utimes(pendingBundle, 0, 0));
      yield* fileSystem.writeFileString(
        path.join(outboxDir, "pending1.json"),
        `${JSON.stringify({
          resultId: "pending1",
          threadId: String(pendingThreadId),
          projectId: "project:box",
          worktreePath: pendingWt,
          branch: "compute/pending1",
          baseCommit: packed.tip,
          tip: packed.tip,
          snapshot: packed.tip,
          status: "completed",
          summary: "pending summary",
          resultBranch: "remote/host/pending1",
          hostEnvironmentId: "environment-host",
          repositoryKey: null,
          attempts: 2,
          lastError: "host unreachable",
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          bundlePath: pendingBundle,
          nextAttemptAt: 0,
        })}\n`,
      );
      // A stale "bundle" whose removal will fail (a non-empty directory
      // where a file should be): the janitor must report it, not claim it.
      const lockedBundle = path.join(outboxDir, "locked.bundle");
      yield* fileSystem.makeDirectory(lockedBundle);
      yield* fileSystem.writeFileString(path.join(lockedBundle, "inside.txt"), "locked");
      yield* Effect.promise(() => NodeFSP.utimes(lockedBundle, 0, 0));

      const before = yield* worktreeCount(box);
      yield* TestClock.adjust("8 days");
      const report = yield* compute.sweepOrphansReport();
      const removed = report.removed;
      const skippedById = new Map(report.skipped.map((item) => [item.id, item.reason]));
      const errorsById = new Map(report.errors.map((item) => [item.id, item.reason]));
      assert.include(removed, "orphan1");
      assert.include(removed, "compute/stray1");
      assert.include(removed, "stale.bundle");
      assert.notInclude(removed, "live1");
      assert.notInclude(removed, "dirty1");
      assert.notInclude(removed, "unmarked1");
      assert.notInclude(removed, "pending1");
      assert.notInclude(removed, "ahead1");
      assert.notInclude(removed, "unknown1");
      assert.notInclude(removed, "compute/unique1");
      assert.notInclude(removed, "locked.bundle");
      assert.notInclude(removed, "pending1.bundle");
      assert.equal(skippedById.get("live1"), "run-not-terminal");
      assert.equal(skippedById.get("dirty1"), "worktree-dirty");
      assert.equal(skippedById.get("unmarked1"), "worktree-unmarked");
      assert.equal(skippedById.get("pending1"), "pending-outbox-entry");
      assert.equal(skippedById.get("ahead1"), "branch-has-unique-commits");
      assert.equal(skippedById.get("unknown1"), "thread-state-unknown");
      assert.equal(skippedById.get("compute/unique1"), "branch-has-unique-commits");
      assert.isTrue(errorsById.has("locked.bundle"), JSON.stringify(report.errors));

      assert.isFalse(yield* fileSystem.exists(orphanWt));
      assert.isFalse(yield* branchExists(box, "compute/orphan1"));
      assert.isFalse(yield* branchExists(box, "compute/stray1"));
      assert.isFalse(yield* fileSystem.exists(staleBundle));

      // The live job and the user's own worktree are untouched.
      assert.isTrue(yield* fileSystem.exists(liveWt));
      assert.isTrue(yield* branchExists(box, "compute/live1"));
      assert.isTrue(yield* fileSystem.exists(userWt));
      assert.isTrue(yield* branchExists(box, "feature/keep"));
      assert.equal(yield* worktreeCount(box), before - 1);

      // Preserved work really is preserved: dirty edits, pending delivery,
      // unique commits, and the records pointing at all of them survive.
      assert.isTrue(yield* fileSystem.exists(dirtyWt));
      assert.include(
        yield* fileSystem.readFileString(path.join(dirtyWt, "app.ts")),
        "export const v = 99;",
      );
      assert.isTrue(yield* branchExists(box, "compute/dirty1"));
      assert.isTrue(yield* fileSystem.exists(unmarkedWt));
      assert.isTrue(yield* branchExists(box, "compute/unmarked1"));
      assert.isTrue(yield* fileSystem.exists(pendingWt));
      assert.isTrue(yield* fileSystem.exists(pendingBundle));
      assert.isTrue(yield* fileSystem.exists(aheadWt));
      assert.isTrue(yield* branchExists(box, "compute/ahead1"));
      assert.isTrue(yield* fileSystem.exists(unknownWt));
      assert.isTrue(yield* branchExists(box, "compute/unique1"));
      assert.isTrue(yield* fileSystem.exists(lockedBundle));
      for (const preserved of ["dirty1", "unmarked1", "pending1", "ahead1", "unknown1"]) {
        assert.isTrue(
          Option.isSome(yield* compute.forkById(preserved)),
          `${preserved} fork record must survive a skipped sweep`,
        );
      }
      assert.isTrue(Option.isNone(yield* compute.forkById("orphan1")));
    }),
  ).pipe(
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
  ),
);

// An unreadable fork record might own any stray branch, and an unreadable
// outbox entry might reference any bundle: both passes wait rather than
// reclaiming on a guess, and the refusal is reported, not silent.
it.effect("janitor refuses branch and bundle sweeps when records cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-compute-janitor-corrupt-",
      }).pipe(Layer.provide(NodeServices.layer));
      const base = Layer.mergeAll(configLayer, NodeServices.layer, NodeCrypto.layer).pipe(
        Layer.provideMerge(VcsProcess.layer),
      );
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const ctx = yield* Layer.build(
        Layer.mergeAll(withGit, ComputeService.layer.pipe(Layer.provide(withGit))),
      );
      const compute = Context.get(ctx, ComputeService.ComputeService);
      const stateDir = Context.get(ctx, ServerConfig.ServerConfig).stateDir;
      const forksDir = path.join(stateDir, "compute", "forks");
      const outboxDir = path.join(stateDir, "compute", "outbox");
      yield* fileSystem.makeDirectory(forksDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(forksDir, "broken.json"), "not json\n");
      yield* fileSystem.makeDirectory(outboxDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outboxDir, "broken-entry.json"), "not json\n");
      const orphanedBundle = path.join(outboxDir, "orphaned.bundle");
      yield* fileSystem.writeFileString(orphanedBundle, "maybe referenced");
      yield* Effect.promise(() => NodeFSP.utimes(orphanedBundle, 0, 0));

      yield* TestClock.adjust("8 days");
      const report = yield* compute.sweepOrphansReport();
      assert.deepEqual(report.removed, []);
      const errorsById = new Map(report.errors.map((item) => [item.id, item.reason]));
      assert.equal(errorsById.get("compute-fork-records"), "fork-records-unreadable");
      assert.equal(errorsById.get("compute-outbox-bundles"), "outbox-entries-unreadable");
      assert.isTrue(yield* fileSystem.exists(orphanedBundle));
    }),
  ).pipe(
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
  ),
);

// The destructive primitive itself must refuse: a dirty, detached,
// differently-branched, unmarked, or moved worktree is never force-removed,
// and a branch ref is deleted only against the tip the caller verified.
it.effect("removeComputeWorktree refuses dirty, detached, mismatched, and moved work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-remove-compute-" });
      const repo = path.join(root, "repo");
      yield* fileSystem.makeDirectory(repo);
      yield* sh(repo, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(repo, "app.ts"), "export const v = 1;\n");
      yield* sh(repo, ["add", "."]);
      yield* sh(repo, ["commit", "--quiet", "-m", "base"]);
      const baseSha = yield* sh(repo, ["rev-parse", "HEAD"]);

      const gitLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer).pipe(
        Layer.provideMerge(VcsProcess.layer),
        Layer.provideMerge(HandoffGit.layer),
      );
      const git = yield* HandoffGit.HandoffGit.pipe(Effect.provide(gitLayer));

      const makeWorktree = (name: string, branch: string) =>
        Effect.gen(function* () {
          const worktreePath = path.join(root, name);
          yield* sh(repo, ["worktree", "add", "-b", branch, worktreePath, baseSha]);
          // The marker HandoffImport writes: the bare compute id plus newline.
          yield* fileSystem.writeFileString(
            path.join(worktreePath, ".tess-compute-worktree"),
            `${branch.split("/")[1]}\n`,
          );
          return worktreePath;
        });

      const attempt = (
        input: Parameters<HandoffGit.HandoffGit["Service"]["removeComputeWorktree"]>[0],
      ) => git.removeComputeWorktree(input).pipe(Effect.result);

      // Dirty worktree: refused, then the same call succeeds once clean.
      const dirtyWt = yield* makeWorktree("wt-gd1", "compute/gd1");
      yield* fileSystem.writeFileString(path.join(dirtyWt, "app.ts"), "export const v = 2;\n");
      const dirtyResult = yield* attempt({
        repoRoot: repo,
        worktreePath: dirtyWt,
        branch: "compute/gd1",
        expectedTip: baseSha,
        expectedMarker: "gd1",
      });
      assert.isTrue(Result.isFailure(dirtyResult));
      assert.isTrue(yield* fileSystem.exists(dirtyWt));
      assert.isTrue(yield* branchExists(repo, "compute/gd1"));
      yield* sh(dirtyWt, ["add", ".tess-compute-worktree"]);
      const result = yield* git.pack({
        cwd: dirtyWt,
        handoffId: "gd1",
        outDir: root,
        computeResult: {},
      });
      const receipt = {
        repoRoot: repo,
        worktreePath: dirtyWt,
        branch: "compute/gd1",
        expectedTip: baseSha,
        expectedMarker: "gd1",
        deliveredSnapshot: result.snapshot,
      };
      assert.equal(yield* git.removeComputeWorktree(receipt), "kept");
      assert.equal(
        yield* sh(dirtyWt, ["show", `${result.snapshot}:app.ts`]),
        "export const v = 2;",
      );
      assert.equal(yield* sh(dirtyWt, ["ls-tree", "--name-only", result.snapshot]), "app.ts");
      for (const ref of (yield* sh(dirtyWt, ["bundle", "list-heads", result.bundlePath])).split(
        "\n",
      )) {
        assert.notInclude(
          yield* sh(dirtyWt, ["ls-tree", "--name-only", ref.split(" ")[0]!]),
          ".tess-compute-worktree",
        );
      }
      assert.equal(
        yield* sh(dirtyWt, ["diff", "--cached", "--name-only"]),
        ".tess-compute-worktree",
      );
      yield* sh(dirtyWt, ["restore", "--staged", ".tess-compute-worktree"]);
      assert.isTrue(yield* fileSystem.exists(dirtyWt));
      assert.isTrue(yield* branchExists(repo, "compute/gd1"));
      yield* fileSystem.writeFileString(path.join(dirtyWt, "later.txt"), "after the result landed");
      assert.isTrue(Result.isFailure(yield* attempt(receipt)));
      assert.equal(
        yield* fileSystem.readFileString(path.join(dirtyWt, "later.txt")),
        "after the result landed",
      );
      yield* fileSystem.remove(path.join(dirtyWt, "later.txt"));
      yield* fileSystem.writeFileString(path.join(dirtyWt, "app.ts"), "export const v = 1;\n");
      const cleanedResult = yield* attempt({
        repoRoot: repo,
        worktreePath: dirtyWt,
        branch: "compute/gd1",
        expectedTip: baseSha,
        expectedMarker: "gd1",
      });
      assert.isTrue(Result.isSuccess(cleanedResult));
      assert.isFalse(yield* fileSystem.exists(dirtyWt));
      assert.isFalse(yield* branchExists(repo, "compute/gd1"));

      const committed = yield* makeWorktree("wt-committed", "compute/committed");
      yield* sh(committed, ["add", "-A"]);
      yield* sh(committed, ["commit", "-qm", "save all files"]);
      const packed = yield* git.pack({
        cwd: committed,
        handoffId: "committed",
        outDir: root,
        computeResult: {},
      });
      assert.equal(yield* sh(committed, ["ls-tree", "--name-only", packed.snapshot]), "app.ts");
      yield* git.removeComputeWorktree({
        repoRoot: repo,
        worktreePath: committed,
        branch: "compute/committed",
        expectedTip: packed.tip,
        expectedMarker: "committed",
        deliveredSnapshot: packed.snapshot,
      });
      assert.isFalse(yield* fileSystem.exists(committed));

      // Detached HEAD in the worktree: refused until back on the branch.
      const detachedWt = yield* makeWorktree("wt-gd2", "compute/gd2");
      yield* sh(detachedWt, ["checkout", "--quiet", "--detach", "HEAD"]);
      const detachedResult = yield* attempt({
        repoRoot: repo,
        worktreePath: detachedWt,
        branch: "compute/gd2",
        expectedTip: baseSha,
        expectedMarker: "gd2",
      });
      assert.isTrue(Result.isFailure(detachedResult));
      assert.isTrue(yield* fileSystem.exists(detachedWt));
      assert.isTrue(yield* branchExists(repo, "compute/gd2"));
      yield* sh(detachedWt, ["checkout", "--quiet", "compute/gd2"]);

      // Checked out at a different branch: refused.
      yield* sh(detachedWt, ["checkout", "--quiet", "-b", "feature/other"]);
      const otherBranchResult = yield* attempt({
        repoRoot: repo,
        worktreePath: detachedWt,
        branch: "compute/gd2",
        expectedTip: baseSha,
        expectedMarker: "gd2",
      });
      assert.isTrue(Result.isFailure(otherBranchResult));
      assert.isTrue(yield* fileSystem.exists(detachedWt));
      assert.isTrue(yield* branchExists(repo, "compute/gd2"));

      // Marker identity mismatch: refused, and the marker survives refusal.
      const unmarkedWt = yield* makeWorktree("wt-gd4", "compute/gd4");
      const markerResult = yield* attempt({
        repoRoot: repo,
        worktreePath: unmarkedWt,
        branch: "compute/gd4",
        expectedTip: baseSha,
        expectedMarker: "somebody-else",
      });
      assert.isTrue(Result.isFailure(markerResult));
      assert.isTrue(yield* fileSystem.exists(unmarkedWt));
      assert.isTrue(yield* branchExists(repo, "compute/gd4"));
      assert.equal(
        (yield* fileSystem.readFileString(path.join(unmarkedWt, ".tess-compute-worktree"))).trim(),
        "gd4",
      );

      // Expected-tip mismatch (the branch moved since the caller looked):
      // refused and the ref is left exactly as it is.
      const movedWt = yield* makeWorktree("wt-gd5", "compute/gd5");
      const movedResult = yield* attempt({
        repoRoot: repo,
        worktreePath: movedWt,
        branch: "compute/gd5",
        expectedTip: "0".repeat(40),
        expectedMarker: "gd5",
      });
      assert.isTrue(Result.isFailure(movedResult));
      assert.isTrue(yield* fileSystem.exists(movedWt));
      assert.equal(yield* sh(repo, ["rev-parse", "refs/heads/compute/gd5"]), baseSha);

      // Branch-only compare-and-delete against a missing worktree path.
      yield* sh(repo, ["branch", "compute/gd6", baseSha]);
      const missingPath = path.join(repo, ".tess-compute-missing-worktree");
      const wrongTipResult = yield* attempt({
        repoRoot: repo,
        worktreePath: missingPath,
        branch: "compute/gd6",
        expectedTip: "0".repeat(40),
      });
      assert.isTrue(Result.isFailure(wrongTipResult));
      assert.isTrue(yield* branchExists(repo, "compute/gd6"));
      const rightTipResult = yield* attempt({
        repoRoot: repo,
        worktreePath: missingPath,
        branch: "compute/gd6",
        expectedTip: baseSha,
      });
      assert.isTrue(Result.isSuccess(rightTipResult));
      assert.isFalse(yield* branchExists(repo, "compute/gd6"));
    }),
  ).pipe(
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
  ),
);
