// @effect-diagnostics nodeBuiltinImport:off - the upload endpoint in this test writes raw request bytes.
import * as NodeFSP from "node:fs/promises";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, PeerLinkError, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ComputeService from "./ComputeService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

// A finished fork on this machine: its result is packed into the durable
// outbox, delivery to an unreachable host leaves it (and the worktree) in
// place with backoff recorded, and delivery once the host answers lands it
// there and only then cleans up here.

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ComputeOutbox.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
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

const boxThreadId = ThreadId.make("thread:box-worker");
const watcherThreadId = ThreadId.make("thread:box-watcher");

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-outbox-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
  yield* sh(seed, ["add", "."]);
  yield* sh(seed, ["commit", "--quiet", "-m", "base"]);
  yield* sh(seed, ["remote", "add", "origin", origin]);
  yield* sh(seed, ["push", "--quiet", "origin", "main"]);
  const host = path.join(root, "host");
  const box = path.join(root, "box");
  yield* sh(root, ["clone", "--quiet", origin, host]);
  yield* sh(root, ["clone", "--quiet", origin, box]);
  yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
  yield* sh(host, ["commit", "--quiet", "-am", "base v2"]);
  const outDir = path.join(root, "out");
  yield* fileSystem.makeDirectory(outDir);
  return { root, host, box, outDir };
});

it.effect("an unreachable host keeps the result pending; ack cleans up", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, host, box, outDir } = yield* setup;
      const git = yield* HandoffGit.HandoffGit.pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer).pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(HandoffGit.layer),
          ),
        ),
      );
      const packedBase = yield* git.packCommit({ cwd: host, name: "base", outDir });
      const worktreePath = path.join(root, "box-compute");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath,
        branch: "compute/c1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* fileSystem.writeFileString(path.join(worktreePath, "app.ts"), "export const v = 3;\n");
      yield* sh(worktreePath, ["commit", "--quiet", "-am", "worker v3"]);

      const hostId = EnvironmentId.make("environment-host");
      const reachablePort = yield* Ref.make<number | null>(null);
      const ctxRef = yield* Ref.make<Context.Context<ComputeService.ComputeService> | null>(null);
      const uploadPathRef = yield* Ref.make(path.join(root, "uploaded.bundle"));
      const landedSignal = yield* Deferred.make<void>();
      const watcherLanded = yield* Deferred.make<void>();

      const layerForwarding = Layer.mock(PeerForwarding.PeerForwarding)({
        call: (scope, tool, environmentId, params) =>
          Effect.suspend(() => {
            const args = params as Record<string, unknown>;
            if (tool.name === "t3_attachment_prepare_upload") {
              return Effect.succeed({
                attachmentId: "pending-upload-1",
                relativeUrl: "/upload",
                expiresAt: 0,
              }) as never;
            }
            if (tool.name === "t3_compute_land") {
              return Effect.gen(function* () {
                const ctx = yield* Ref.get(ctxRef);
                if (ctx === null) return yield* Effect.die("ctx not built");
                const compute = Context.get(ctx, ComputeService.ComputeService);
                const uploaded = yield* Ref.get(uploadPathRef);
                const landed = yield* compute.landOnHost({
                  repoRoot: host,
                  bundlePath: uploaded,
                  resultId: String(args.resultId),
                  branch: String(args.resultBranch),
                  tip: String(args.tip),
                  snapshot: String(args.snapshot),
                  status: (args.status ?? "completed") as never,
                  summary: String(args.summary ?? ""),
                });
                if (String(args.resultId) === "c2") {
                  yield* Deferred.succeed(watcherLanded, undefined);
                } else {
                  yield* Deferred.succeed(landedSignal, undefined);
                }
                return {
                  resultId: args.resultId,
                  branch: landed.branch,
                  tip: args.tip,
                  alreadyLanded: landed.alreadyLanded,
                };
              }) as never;
            }
            return Effect.die(`unexpected tool ${tool.name}`) as never;
          }),
      });
      const layerLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Ref.get(reachablePort).pipe(
            Effect.flatMap((port) =>
              port === null
                ? Effect.fail(
                    new PeerLinkError({
                      reason: "unreachable",
                      message: "host unreachable",
                    } as never),
                  )
                : Effect.succeed({
                    url: `http://127.0.0.1:${port}`,
                    token: "t",
                    link: {},
                    capabilities: {},
                  }),
            ),
          ) as never,
        get: () => Effect.succeedSome({ label: "Host", access: "full-access" }) as never,
      });
      const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Effect.succeed({
            thread: { id: threadId, providerInstanceId: ProviderInstanceId.make("codex") },
            messages: [{ text: "worker summary", streaming: false }],
          }) as never,
        streamDomainEvents: Stream.fromIterable([
          { type: "run.updated", threadId: watcherThreadId, payload: { status: "completed" } },
        ]) as never,
      });
      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-compute-outbox-",
      }).pipe(Layer.provide(NodeServices.layer));
      const base = Layer.mergeAll(
        configLayer,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-box")),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed({ canonicalKey: "github.com/acme/app" }) as never,
        }),
        layerThreads,
        layerForwarding,
        layerLinks,
        FetchHttpClient.layer,
      ).pipe(Layer.provideMerge(VcsProcess.layer));
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const ctx = yield* Layer.build(
        Layer.mergeAll(withGit, ComputeService.layer.pipe(Layer.provide(withGit))),
      );
      yield* Ref.set(ctxRef, ctx);
      const compute = Context.get(ctx, ComputeService.ComputeService);
      const record: ComputeService.ComputeForkRecord = {
        computeId: "c1",
        threadId: boxThreadId,
        projectId: "project:box",
        repoRoot: box,
        worktreePath,
        branch: "compute/c1",
        baseCommit: packedBase.tip,
        baseBranch: "main",
        hostEnvironmentId: hostId,
        hostThreadId: "thread:host-parent",
        resultBranch: "remote/host/c1",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* compute.registerFork(record);

      // The upload endpoint the host side would serve, on a real socket.
      const uploadPath = yield* Ref.get(uploadPathRef);
      const app = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const bytes = yield* request.stream.pipe(
          Stream.runCollect,
          Effect.map((chunks) => {
            const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
            let offset = 0;
            for (const chunk of chunks) {
              out.set(chunk, offset);
              offset += chunk.byteLength;
            }
            return out;
          }),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(uploadPath, bytes));
        return HttpServerResponse.empty({ status: 204 });
      });
      const serverCtx = yield* HttpServer.serve(app).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.fresh,
        Layer.build,
      );
      const address = Context.get(serverCtx, HttpServer.HttpServer).address;
      if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
      const port = address.port;

      // Prepare, then deliver while the host is unreachable: nothing is lost.
      const entry = yield* compute.prepareResult(record, "completed", "worker summary");
      assert.equal(entry.resultId, "c1");
      assert.equal(entry.resultBranch, "remote/host/c1");
      assert.equal(entry.repositoryKey, "github.com/acme/app");
      const preparedAgain = yield* compute.prepareResult(record, "completed", "worker summary");
      assert.equal(preparedAgain.createdAt, entry.createdAt);
      const missed = yield* compute.deliver("c1");
      assert.isFalse(missed.delivered);
      assert.isDefined(missed.error);
      const pending = yield* compute.listOutbox();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.attempts, 1);
      assert.isTrue(yield* fileSystem.exists(worktreePath));
      assert.isTrue(Option.isSome(yield* compute.forkById("c1")));

      // The host answers: delivery lands the branch there and cleans up here.
      yield* Ref.set(reachablePort, port);
      const delivered = yield* compute.deliver("c1");
      assert.isTrue(delivered.delivered, delivered.error ?? "");
      assert.equal(delivered.branch, "remote/host/c1");
      assert.equal(yield* sh(host, ["rev-parse", "refs/heads/remote/host/c1"]), entry.snapshot);
      assert.equal((yield* compute.listOutbox()).length, 0);
      assert.isFalse(yield* fileSystem.exists(worktreePath));
      assert.isTrue(Option.isNone(yield* compute.forkById("c1")));

      // The watcher: a forked thread ending prepares and delivers its result
      // without anyone asking.
      const worktree2 = path.join(root, "box-compute-2");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree2,
        branch: "compute/c2",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* fileSystem.writeFileString(path.join(worktree2, "app.ts"), "export const v = 4;\n");
      yield* sh(worktree2, ["commit", "--quiet", "-am", "watcher v4"]);
      const record2: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "c2",
        threadId: watcherThreadId,
        worktreePath: worktree2,
        branch: "compute/c2",
        resultBranch: "remote/host/c2",
      };
      yield* compute.registerFork(record2);
      yield* compute.start_();
      yield* Deferred.await(watcherLanded);
      // The signal fires inside the land call; one more deliver drains the
      // acknowledgement cleanup that follows it (and is a no-op once done).
      yield* compute.deliver("c2");
      assert.equal((yield* compute.listOutbox()).length, 0);
      assert.isFalse(yield* fileSystem.exists(worktree2));
      assert.equal(
        yield* sh(host, ["log", "-1", "--format=%s", "refs/heads/remote/host/c2"]),
        "Tess handoff c2",
      );
    }),
  ).pipe(
    Effect.scoped,
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
  ),
);
