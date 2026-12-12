// @effect-diagnostics nodeBuiltinImport:off - the stale-bundle fixture backdates a file's mtime.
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
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ComputeService from "./ComputeService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

// The janitor removes only marked compute leftovers past the age bound with
// no live job: a live fork and a user's own worktree survive it.

const orphanThreadId = ThreadId.make("thread:orphan");
const liveThreadId = ThreadId.make("thread:live");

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
      // A user's own worktree: no fork record, no marker, ordinary branch.
      const userWt = path.join(root, "wt-user");
      yield* sh(box, ["worktree", "add", "-b", "feature/keep", userWt]);
      // A stray compute branch with no record at all.
      yield* sh(box, ["branch", "compute/stray1", baseSha]);

      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-compute-janitor-",
      }).pipe(Layer.provide(NodeServices.layer));
      const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Effect.succeed({
            thread: { id: threadId, providerInstanceId: ProviderInstanceId.make("codex") },
            runs: threadId === liveThreadId ? [{ status: "running" }] : [{ status: "completed" }],
            messages: [],
          }) as never,
      });
      const base = Layer.mergeAll(
        configLayer,
        NodeServices.layer,
        NodeCrypto.layer,
        layerThreads,
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
      ).pipe(Layer.provideMerge(VcsProcess.layer));
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const ctx = yield* Layer.build(
        Layer.mergeAll(withGit, ComputeService.layer.pipe(Layer.provide(withGit))),
      );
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

      // An unreferenced bundle backdated past the bound.
      const stateDir = Context.get(ctx, ServerConfig.ServerConfig).stateDir;
      const staleBundle = path.join(stateDir, "compute", "outbox", "stale.bundle");
      yield* fileSystem.makeDirectory(path.join(stateDir, "compute", "outbox"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(staleBundle, "stale");
      yield* Effect.promise(() => NodeFSP.utimes(staleBundle, 0, 0));

      const before = yield* worktreeCount(box);
      yield* TestClock.adjust("8 days");
      const removed = yield* compute.sweepOrphans();
      assert.include(removed, "orphan1");
      assert.include(removed, "compute/stray1");
      assert.include(removed, "stale.bundle");
      assert.notInclude(removed, "live1");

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
