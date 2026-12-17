// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upload endpoint in this test writes raw request bytes.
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
import * as Result from "effect/Result";
import * as Base64 from "effect/encoding/Base64";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ComputeService from "./ComputeService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, noLinks } from "./PeerLinks.testkit.ts";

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
const recoveryThreadId = ThreadId.make("thread:box-recovery");
const refreshThreadId = ThreadId.make("thread:box-refresh");
const deliverRefreshThreadId = ThreadId.make("thread:box-deliver-refresh");
const ackRaceThreadId = ThreadId.make("thread:box-ack-race");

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
      // The marker HandoffImport writes into every compute worktree it creates.
      const markComputeWorktree = (worktreePath: string, computeId: string) =>
        fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
      const worktreePath = path.join(root, "box-compute");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath,
        branch: "compute/c1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktreePath, "c1");
      yield* fileSystem.writeFileString(path.join(worktreePath, "app.ts"), "export const v = 3;\n");
      yield* sh(worktreePath, ["commit", "--quiet", "-am", "worker v3"]);

      const hostId = EnvironmentId.make("environment-host");
      const reachablePort = yield* Ref.make<number | null>(null);
      const ctxRef = yield* Ref.make<Context.Context<ComputeService.ComputeService> | null>(null);
      const uploadPathRef = yield* Ref.make(path.join(root, "uploaded.bundle"));
      const landedSignal = yield* Deferred.make<void>();
      const watcherLanded = yield* Deferred.make<void>();
      const recoveryLanded = yield* Deferred.make<void>();
      const refreshLanded = yield* Deferred.make<void>();

      const layerForwarding = Layer.succeed(PeerForwarding.PeerForwarding, {
        readThread: () => Effect.die("unexpected read"),
        interruptThread: () => Effect.die("unexpected interrupt"),
        waitForThread: () => Effect.die("unexpected wait"),
        links: () => Effect.die("unexpected links"),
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
                } else if (String(args.resultId) === "c3") {
                  yield* Deferred.succeed(recoveryLanded, undefined);
                } else if (String(args.resultId) === "r1") {
                  yield* Deferred.succeed(refreshLanded, undefined);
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
      const layerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        ...noLinks,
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
      const worker = ComputeService.layerWithThreads({
        getThreadRecords: (threadId) =>
          Effect.succeed({
            thread: { id: threadId, providerInstanceId: ProviderInstanceId.make("codex") },
            messages:
              threadId === refreshThreadId
                ? [{ runId: "run:2", role: "assistant", text: "second reply", streaming: false }]
                : threadId === deliverRefreshThreadId
                  ? [
                      {
                        runId: "run:2",
                        role: "assistant",
                        text: "deliver reply",
                        streaming: false,
                      },
                    ]
                  : [{ text: "worker summary", streaming: false }],
            runs:
              threadId === recoveryThreadId
                ? [{ status: "completed" }]
                : threadId === refreshThreadId || threadId === deliverRefreshThreadId
                  ? [
                      { id: "run:1", ordinal: 1, status: "completed" },
                      { id: "run:2", ordinal: 2, status: "completed" },
                    ]
                  : [],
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
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getDescriptor: Effect.succeed(descriptorOf("environment-box", "Box")),
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-box")),
        }),
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () => Effect.succeed({ canonicalKey: "github.com/acme/app" }) as never,
        }),
        layerForwarding,
        layerLinks,
        FetchHttpClient.layer,
      ).pipe(Layer.provideMerge(VcsProcess.layer));
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const ctx = yield* Layer.build(Layer.mergeAll(withGit, worker.pipe(Layer.provide(withGit))));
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

      // A host with a link this way can pull the pending bundle in bounded
      // chunks, but only for the host it was delegated to.
      const wrongPull = yield* Effect.result(
        compute.pullOutboxEntry({
          resultId: "c1",
          hostEnvironmentId: EnvironmentId.make("environment-other"),
        }),
      );
      assert.isTrue(Result.isFailure(wrongPull));
      const missingPull = yield* Effect.result(
        compute.pullOutboxEntry({
          resultId: "missing",
          hostEnvironmentId: hostId,
        }),
      );
      assert.isTrue(
        Result.isFailure(missingPull) && missingPull.failure.startsWith("No pending result"),
      );
      const pulledChunks: Array<Uint8Array> = [];
      let pullOffset = 0;
      let pulledEntry: (typeof pending)[number] | undefined;
      let pulledBytes = 0;
      while (true) {
        const pulled = yield* compute.pullOutboxEntry({
          resultId: "c1",
          hostEnvironmentId: hostId,
          offset: pullOffset,
          maxBytes: 32,
        });
        pulledEntry ??= pulled.entry;
        pulledBytes = pulled.bundleBytes;
        assert.equal(pulled.offset, pullOffset);
        const decoded = Base64.decode(pulled.chunkBase64);
        assert.isTrue(Result.isSuccess(decoded));
        if (Result.isSuccess(decoded)) {
          assert.equal(decoded.success.byteLength, pulled.nextOffset - pulled.offset);
          pulledChunks.push(decoded.success);
        }
        if (pulled.complete) {
          assert.equal(pulled.nextOffset, pulled.bundleBytes);
          break;
        }
        assert.isTrue(pulled.nextOffset > pullOffset);
        pullOffset = pulled.nextOffset;
      }
      assert.equal(
        pulledChunks.reduce((total, chunk) => total + chunk.byteLength, 0),
        pulledBytes,
      );
      assert.isTrue(pulledBytes > 0);
      assert.equal(pulledEntry?.summary, pending[0]!.summary);
      const pastEnd = yield* Effect.result(
        compute.pullOutboxEntry({
          resultId: "c1",
          hostEnvironmentId: hostId,
          offset: pulledBytes + 1,
        }),
      );
      assert.isTrue(Result.isFailure(pastEnd) && pastEnd.failure.startsWith("The pull offset"));

      // The host answers: delivery lands the branch there and cleans up here.
      yield* Ref.set(reachablePort, port);
      const delivered = yield* compute.deliver("c1");
      assert.isTrue(delivered.delivered, delivered.error ?? "");
      assert.equal(delivered.branch, "remote/host/c1");
      assert.equal(yield* sh(host, ["rev-parse", "refs/heads/remote/host/c1"]), entry.snapshot);
      assert.equal((yield* compute.listOutbox()).length, 0);
      assert.isFalse(yield* fileSystem.exists(worktreePath));
      assert.isTrue(Option.isNone(yield* compute.forkById("c1")));
      assert.isFalse(yield* compute.ackOutboxEntry({ resultId: "c1", hostEnvironmentId: hostId }));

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
      yield* markComputeWorktree(worktree2, "c2");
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

      // Landed records are deleted once the follower has read them.
      assert.isTrue(Option.isSome(yield* compute.landed("c1")));
      yield* compute.deleteLanded("c1");
      assert.isTrue(Option.isNone(yield* compute.landed("c1")));

      // Startup recovery: a fork whose run finished before this start, and
      // was never packed, is prepared and delivered by the sweep.
      const worktree3 = path.join(root, "box-compute-3");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree3,
        branch: "compute/c3",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktree3, "c3");
      yield* fileSystem.writeFileString(path.join(worktree3, "app.ts"), "export const v = 5;\n");
      yield* sh(worktree3, ["commit", "--quiet", "-am", "recovered v5"]);
      yield* compute.registerFork({
        ...record,
        computeId: "c3",
        threadId: recoveryThreadId,
        worktreePath: worktree3,
        branch: "compute/c3",
        resultBranch: "remote/host/c3",
      });
      yield* compute.start_();
      const recovered = yield* Deferred.await(recoveryLanded).pipe(
        Effect.timeout("30 seconds"),
        Effect.option,
      );
      assert.isTrue(Option.isSome(recovered));
      yield* compute.deliver("c3");
      assert.equal(
        yield* sh(host, ["log", "-1", "--format=%s", "refs/heads/remote/host/c3"]),
        "Tess handoff c3",
      );
      assert.isFalse(yield* fileSystem.exists(worktree3));

      // A later terminal run while the result is still pending refreshes the
      // packed summary and git tip instead of freezing the first turn's reply.
      const worktreeRefresh = path.join(root, "box-compute-refresh");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktreeRefresh,
        branch: "compute/r1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktreeRefresh, "r1");
      yield* fileSystem.writeFileString(
        path.join(worktreeRefresh, "app.ts"),
        "export const v = 7;\n",
      );
      yield* sh(worktreeRefresh, ["commit", "--quiet", "-am", "first turn"]);
      const refreshRecord: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "r1",
        threadId: refreshThreadId,
        worktreePath: worktreeRefresh,
        branch: "compute/r1",
        resultBranch: "remote/host/r1",
      };
      yield* compute.registerFork(refreshRecord);
      yield* compute.prepareResult(refreshRecord, "completed", "first reply");
      yield* fileSystem.writeFileString(
        path.join(worktreeRefresh, "app.ts"),
        "export const v = 8;\n",
      );
      yield* sh(worktreeRefresh, ["commit", "--quiet", "-am", "second turn"]);
      // Pulling refreshes the pending result first, so the host sees the later
      // turn's reply and commits instead of the frozen first turn.
      const pulledRefresh = yield* compute.pullOutboxEntry({
        resultId: "r1",
        hostEnvironmentId: hostId,
      });
      assert.equal(pulledRefresh.entry.summary, "second reply");
      assert.equal(pulledRefresh.entry.tip, yield* sh(worktreeRefresh, ["rev-parse", "HEAD"]));
      assert.isTrue(pulledRefresh.complete);
      yield* compute.start_();
      const refreshedLanded = yield* Deferred.await(refreshLanded).pipe(
        Effect.timeout("30 seconds"),
        Effect.option,
      );
      assert.isTrue(Option.isSome(refreshedLanded));
      yield* compute.deliver("r1");
      const refreshRecordLanded = yield* compute.landed("r1");
      assert.equal(
        Option.isSome(refreshRecordLanded) ? refreshRecordLanded.value.summary : null,
        "second reply",
      );
      assert.equal(
        yield* sh(host, ["show", "refs/heads/remote/host/r1:app.ts"]),
        "export const v = 8;",
      );
      yield* compute.deleteLanded("r1");

      // Delivering a pending result also refreshes it first, so an explicit
      // retry lands the later turn's reply and tip instead of the first one.
      const worktreeDeliverRefresh = path.join(root, "box-compute-deliver-refresh");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktreeDeliverRefresh,
        branch: "compute/dr1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktreeDeliverRefresh, "dr1");
      yield* fileSystem.writeFileString(
        path.join(worktreeDeliverRefresh, "app.ts"),
        "export const v = 13;\n",
      );
      yield* sh(worktreeDeliverRefresh, ["commit", "--quiet", "-am", "deliver first turn"]);
      const deliverRefreshRecord: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "dr1",
        threadId: deliverRefreshThreadId,
        worktreePath: worktreeDeliverRefresh,
        branch: "compute/dr1",
        resultBranch: "remote/host/dr1",
      };
      yield* compute.registerFork(deliverRefreshRecord);
      yield* compute.prepareResult(deliverRefreshRecord, "completed", "first deliver reply");
      yield* fileSystem.writeFileString(
        path.join(worktreeDeliverRefresh, "app.ts"),
        "export const v = 14;\n",
      );
      yield* sh(worktreeDeliverRefresh, ["commit", "--quiet", "-am", "deliver second turn"]);
      const deliverRefreshDelivered = yield* compute.deliver("dr1");
      assert.isTrue(deliverRefreshDelivered.delivered, deliverRefreshDelivered.error ?? "");
      const deliverRefreshLanded = yield* compute.landed("dr1");
      assert.equal(
        Option.isSome(deliverRefreshLanded) ? deliverRefreshLanded.value.summary : null,
        "deliver reply",
      );
      assert.equal(
        yield* sh(host, ["show", "refs/heads/remote/host/dr1:app.ts"]),
        "export const v = 14;",
      );
      yield* compute.deleteLanded("dr1");

      // A host that pulled and landed the result acknowledges it: cleanup runs
      // here, and a repeated ack is harmless. Another host's ack is refused.
      const worktreeAck = path.join(root, "box-compute-a1");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktreeAck,
        branch: "compute/a1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktreeAck, "a1");
      yield* fileSystem.writeFileString(path.join(worktreeAck, "app.ts"), "export const v = 12;\n");
      yield* sh(worktreeAck, ["commit", "--quiet", "-am", "acked v12"]);
      const ackRecord: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "a1",
        threadId: recoveryThreadId,
        worktreePath: worktreeAck,
        branch: "compute/a1",
        resultBranch: "remote/host/a1",
      };
      yield* compute.registerFork(ackRecord);
      yield* compute.prepareResult(ackRecord, "completed", "acked summary");
      const wrongAck = yield* Effect.result(
        compute.ackOutboxEntry({
          resultId: "a1",
          hostEnvironmentId: EnvironmentId.make("environment-other"),
        }),
      );
      assert.isTrue(Result.isFailure(wrongAck));
      assert.isTrue(yield* fileSystem.exists(worktreeAck));
      assert.isTrue(yield* compute.ackOutboxEntry({ resultId: "a1", hostEnvironmentId: hostId }));
      assert.isFalse(yield* fileSystem.exists(worktreeAck));
      assert.equal(
        (yield* compute.listOutbox()).some((entry) => entry.resultId === "a1"),
        false,
      );
      assert.isTrue(Option.isNone(yield* compute.forkById("a1")));
      assert.isFalse(yield* compute.ackOutboxEntry({ resultId: "a1", hostEnvironmentId: hostId }));

      // Age bound: an entry older than the cap is marked expired and backed
      // off on the next prepare, but its worktree, bundle, and entry are
      // retained (they may be the only copy) for retry or explicit discard.
      const worktree4 = path.join(root, "box-compute-4");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree4,
        branch: "compute/c4",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktree4, "c4");
      yield* fileSystem.writeFileString(path.join(worktree4, "app.ts"), "export const v = 6;\n");
      yield* sh(worktree4, ["commit", "--quiet", "-am", "stale v6"]);
      const record4: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "c4",
        threadId: recoveryThreadId,
        worktreePath: worktree4,
        branch: "compute/c4",
        resultBranch: "remote/host/c4",
      };
      yield* compute.registerFork(record4);
      yield* compute.prepareResult(record4, "completed", "stale summary");
      yield* TestClock.adjust("31 days");
      const worktree5 = path.join(root, "box-compute-5");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree5,
        branch: "compute/c5",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktree5, "c5");
      yield* fileSystem.writeFileString(path.join(worktree5, "app.ts"), "export const v = 7;\n");
      yield* sh(worktree5, ["commit", "--quiet", "-am", "fresh v7"]);
      const record5: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "c5",
        threadId: recoveryThreadId,
        worktreePath: worktree5,
        branch: "compute/c5",
        resultBranch: "remote/host/c5",
      };
      yield* compute.registerFork(record5);
      yield* compute.prepareResult(record5, "completed", "fresh summary");
      const retainedExpired = (yield* compute.listOutbox()).find(
        (entry) => entry.resultId === "c4",
      );
      assert.isDefined(retainedExpired);
      assert.isTrue(
        retainedExpired.lastError?.startsWith("Expired") ?? false,
        retainedExpired.lastError ?? "no expiry marker",
      );
      assert.isTrue(yield* fileSystem.exists(worktree4));
      assert.isTrue(Option.isSome(yield* compute.forkById("c4")));
      // An explicit retry still delivers the retained result and only then
      // cleans up, exactly like a result that never aged out.
      const retriedExpired = yield* compute.deliver("c4");
      assert.isTrue(retriedExpired.delivered, retriedExpired.error ?? "");
      assert.equal(
        (yield* compute.listOutbox()).some((entry) => entry.resultId === "c4"),
        false,
      );
      assert.isFalse(yield* fileSystem.exists(worktree4));

      // Discard leaves a tombstone: deliver reports discarded, not missing.
      assert.isTrue(yield* compute.discard("c5"));
      assert.isTrue((yield* compute.deliver("c5")).error?.startsWith("Discarded result") ?? false);
      assert.equal((yield* compute.listOutbox()).length, 0);

      // Failure and cancel exits clean up exactly like success: worktree and
      // compute branch gone, nothing left in the outbox. The landed
      // remote/ branch on the host stays until the user merges or drops it.
      const countWorktrees = (repo: string) =>
        sh(repo, ["worktree", "list", "--porcelain"]).pipe(
          Effect.map(
            (out) => out.split("\n").filter((line) => line.startsWith("worktree ")).length,
          ),
        );
      for (const [suffix, status] of [
        ["c6", "failed"],
        ["c7", "cancelled"],
      ] as const) {
        const wt = path.join(root, `box-compute-${suffix}`);
        yield* git.applyCommit({
          repoRoot: box,
          worktreePath: wt,
          branch: `compute/${suffix}`,
          bundlePath: packedBase.bundlePath,
          tip: packedBase.tip,
        });
        yield* markComputeWorktree(wt, suffix);
        yield* fileSystem.writeFileString(path.join(wt, "app.ts"), "export const v = 8;\n");
        yield* sh(wt, ["commit", "--quiet", "-am", `${status} exit`]);
        const exitRecord: ComputeService.ComputeForkRecord = {
          ...record,
          computeId: suffix,
          threadId: recoveryThreadId,
          worktreePath: wt,
          branch: `compute/${suffix}`,
          resultBranch: `remote/host/${suffix}`,
        };
        yield* compute.registerFork(exitRecord);
        const worktreesBefore = yield* countWorktrees(box);
        yield* compute.prepareResult(exitRecord, status, `${status} summary`);
        const delivered = yield* compute.deliver(suffix);
        assert.isTrue(delivered.delivered);
        assert.isFalse(yield* fileSystem.exists(wt));
        assert.equal(yield* sh(box, ["branch", "--list", `compute/${suffix}`]), "");
        assert.equal(yield* countWorktrees(box), worktreesBefore - 1);
        assert.equal((yield* compute.listOutbox()).length, 0);
      }

      // Post-pack edits are not in the acknowledged bundle, so ack cleanup
      // and discard must refuse to destroy them: first uncommitted, then
      // committed (the branch tip has moved past the packed tip).
      const worktree8 = path.join(root, "box-compute-c8");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree8,
        branch: "compute/c8",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktree8, "c8");
      yield* fileSystem.writeFileString(path.join(worktree8, "app.ts"), "export const v = 9;\n");
      yield* sh(worktree8, ["commit", "--quiet", "-am", "c8 packed"]);
      const record8: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "c8",
        threadId: recoveryThreadId,
        worktreePath: worktree8,
        branch: "compute/c8",
        resultBranch: "remote/host/c8",
      };
      yield* compute.registerFork(record8);
      yield* compute.prepareResult(record8, "completed", "c8 summary");
      yield* fileSystem.writeFileString(path.join(worktree8, "app.ts"), "export const v = 10;\n");
      const dirtyDeliver = yield* compute.deliver("c8");
      assert.isFalse(dirtyDeliver.delivered);
      assert.isTrue(
        (dirtyDeliver.error ?? "").includes("uncommitted"),
        dirtyDeliver.error ?? "no error",
      );
      assert.isTrue(yield* fileSystem.exists(worktree8));
      assert.include(
        yield* fileSystem.readFileString(path.join(worktree8, "app.ts")),
        "export const v = 10;",
      );
      assert.isFalse(yield* compute.discard("c8"));
      assert.isTrue((yield* compute.listOutbox()).some((pending) => pending.resultId === "c8"));
      yield* sh(worktree8, ["commit", "--quiet", "-am", "c8 post-pack commit"]);
      const movedTip = yield* sh(worktree8, ["rev-parse", "HEAD"]);
      const movedDeliver = yield* compute.deliver("c8");
      assert.isFalse(movedDeliver.delivered);
      assert.isTrue(
        (movedDeliver.error ?? "").includes("not the expected"),
        movedDeliver.error ?? "no error",
      );
      assert.isTrue(yield* fileSystem.exists(worktree8));
      assert.equal(yield* sh(box, ["rev-parse", "refs/heads/compute/c8"]), movedTip);
      assert.isTrue((yield* compute.listOutbox()).some((pending) => pending.resultId === "c8"));

      // An unmarked or detached worktree is not ours to remove either:
      // discard refuses until the marker and branch identity are restored,
      // then the same discard cleans up completely.
      const worktree9 = path.join(root, "box-compute-c9");
      yield* git.applyCommit({
        repoRoot: box,
        worktreePath: worktree9,
        branch: "compute/c9",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* markComputeWorktree(worktree9, "c9");
      yield* fileSystem.writeFileString(path.join(worktree9, "app.ts"), "export const v = 11;\n");
      yield* sh(worktree9, ["commit", "--quiet", "-am", "c9 packed"]);
      const record9: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "c9",
        threadId: recoveryThreadId,
        worktreePath: worktree9,
        branch: "compute/c9",
        resultBranch: "remote/host/c9",
      };
      yield* compute.registerFork(record9);
      yield* compute.prepareResult(record9, "completed", "c9 summary");
      yield* fileSystem.remove(path.join(worktree9, ".tess-compute-worktree"));
      assert.isFalse(yield* compute.discard("c9"));
      assert.isTrue(yield* fileSystem.exists(worktree9));
      yield* markComputeWorktree(worktree9, "c9");
      yield* sh(worktree9, ["checkout", "--quiet", "--detach", "HEAD"]);
      assert.isFalse(yield* compute.discard("c9"));
      assert.isTrue(yield* fileSystem.exists(worktree9));
      yield* sh(worktree9, ["checkout", "--quiet", "compute/c9"]);
      assert.isTrue(yield* compute.discard("c9"));
      assert.isFalse(yield* fileSystem.exists(worktree9));
      assert.equal(yield* sh(box, ["branch", "--list", "compute/c9"]), "");
      assert.isTrue((yield* compute.deliver("c9")).error?.startsWith("Discarded result") ?? false);
      assert.equal(
        (yield* compute.listOutbox()).some((pending) => pending.resultId === "c9"),
        false,
      );
      assert.equal(yield* sh(host, ["rev-parse", "refs/heads/remote/host/c1"]), entry.snapshot);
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

// A host pulls snapshot A, a later turn refreshes the pending result to B, and
// the host's ack for A arrives: it must not clean up B, which the host never
// pulled or landed. Pulling B and acknowledging again then cleans up normally.
it.effect.each(["current", "pre-upgrade"])(
  "acknowledging a %s snapshot cannot clean a newer refreshed result",
  (version) =>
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
        const worktreePath = path.join(root, "box-compute-ack-race");
        yield* git.applyCommit({
          repoRoot: box,
          worktreePath,
          branch: "compute/ack-race",
          bundlePath: packedBase.bundlePath,
          tip: packedBase.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          "ack-race\n",
        );
        yield* fileSystem.writeFileString(
          path.join(worktreePath, "app.ts"),
          "export const v = 20;\n",
        );
        yield* sh(worktreePath, ["commit", "--quiet", "-am", "first turn"]);

        const hostId = EnvironmentId.make("environment-host");
        const runs = yield* Ref.make<
          ReadonlyArray<{ id: string; ordinal: number; status: string }>
        >([{ id: "run:1", ordinal: 1, status: "completed" }]);
        const messages = yield* Ref.make<
          ReadonlyArray<{ runId: string; role: string; text: string; streaming: boolean }>
        >([{ runId: "run:1", role: "assistant", text: "first reply", streaming: false }]);
        const worker = ComputeService.layerWithThreads({
          getThreadRecords: (threadId) =>
            Effect.gen(function* () {
              return {
                thread: { id: threadId, providerInstanceId: ProviderInstanceId.make("codex") },
                messages: yield* Ref.get(messages),
                runs: yield* Ref.get(runs),
              } as never;
            }),
          streamDomainEvents: Stream.empty as never,
        });
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-compute-outbox-ack-race-",
        }).pipe(Layer.provide(NodeServices.layer));
        const base = Layer.mergeAll(
          configLayer,
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed(descriptorOf("environment-box", "Box")),
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-box")),
          }),
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed({ canonicalKey: "github.com/acme/app" }) as never,
          }),
        ).pipe(Layer.provideMerge(VcsProcess.layer));
        const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
        const ctx = yield* Layer.build(
          Layer.mergeAll(withGit, worker.pipe(Layer.provide(withGit))),
        );
        const compute = Context.get(ctx, ComputeService.ComputeService);
        const record: ComputeService.ComputeForkRecord = {
          computeId: "ack-race",
          threadId: ackRaceThreadId,
          projectId: "project:box",
          repoRoot: box,
          worktreePath,
          branch: "compute/ack-race",
          baseCommit: packedBase.tip,
          baseBranch: "main",
          hostEnvironmentId: hostId,
          hostThreadId: "thread:host-parent",
          resultBranch: "remote/host/ack-race",
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* compute.registerFork(record);
        yield* compute.prepareResult(record, "completed", "first reply");

        // Host pulls the first snapshot completely.
        const pulledFirst = yield* compute.pullOutboxEntry({
          resultId: record.computeId,
          hostEnvironmentId: hostId,
        });
        assert.isTrue(pulledFirst.complete);
        const firstSnapshot = pulledFirst.entry.snapshot;
        assert.isTrue(pulledFirst.bundleBytes > 0);
        const land = (pulled: typeof pulledFirst) =>
          Effect.gen(function* () {
            const bundlePath = path.join(root, "received.bundle");
            const bytes = Result.getOrThrow(Base64.decode(pulled.chunkBase64));
            yield* fileSystem.writeFile(bundlePath, bytes);
            return yield* compute.landOnHost({
              repoRoot: host,
              branch: record.resultBranch,
              bundlePath,
              tip: pulled.entry.tip,
              snapshot: pulled.entry.snapshot,
              resultId: record.computeId,
              status: pulled.entry.status,
              summary: pulled.entry.summary,
            });
          });
        assert.isFalse((yield* land(pulledFirst)).alreadyLanded);
        if (version === "pre-upgrade") {
          const { stateDir } = Context.get(ctx, ServerConfig.ServerConfig);
          const entryPath = path.join(stateDir, "compute", "outbox", "ack-race.json");
          const legacy: Record<string, unknown> = JSON.parse(
            yield* fileSystem.readFileString(entryPath),
          );
          delete legacy.revision;
          delete legacy.offeredSnapshot;
          delete legacy.firstPulledRevision;
          yield* fileSystem.writeFileString(entryPath, JSON.stringify(legacy));
        }

        // A later turn finishes: refreshing packs snapshot B for the same result.
        yield* fileSystem.writeFileString(
          path.join(worktreePath, "app.ts"),
          "export const v = 21;\n",
        );
        yield* sh(worktreePath, ["commit", "--quiet", "-am", "second turn"]);
        yield* Ref.set(runs, [
          { id: "run:1", ordinal: 1, status: "completed" },
          { id: "run:2", ordinal: 2, status: "completed" },
        ]);
        yield* Ref.set(messages, [
          { runId: "run:2", role: "assistant", text: "second reply", streaming: false },
        ]);
        // Delivery is unwired here, so it refreshes to B and then fails before landing.
        const failed = yield* compute.deliver(record.computeId);
        assert.isFalse(failed.delivered);
        const refreshed = (yield* compute.listOutbox()).find(
          (candidate) => candidate.resultId === record.computeId,
        );
        assert.isDefined(refreshed);
        assert.equal(refreshed.summary, "second reply");
        assert.notEqual(refreshed.snapshot, firstSnapshot);

        // The in-flight ack for A must be refused instead of destroying B.
        const staleAck = yield* Effect.result(
          compute.ackOutboxEntry({ resultId: record.computeId, hostEnvironmentId: hostId }),
        );
        assert.isTrue(Result.isFailure(staleAck));
        assert.isTrue(yield* fileSystem.exists(worktreePath));
        const kept = (yield* compute.listOutbox()).find(
          (candidate) => candidate.resultId === record.computeId,
        );
        assert.isDefined(kept);
        assert.equal(kept.snapshot, refreshed.snapshot);
        assert.isTrue(Option.isSome(yield* compute.forkById(record.computeId)));

        // Pulling and acknowledging the newer snapshot cleans everything up.
        const pulledSecond = yield* compute.pullOutboxEntry({
          resultId: record.computeId,
          hostEnvironmentId: hostId,
        });
        assert.isTrue(pulledSecond.complete);
        assert.equal(pulledSecond.entry.snapshot, refreshed.snapshot);
        assert.isFalse((yield* land(pulledSecond)).alreadyLanded);
        assert.isTrue((yield* land(pulledSecond)).alreadyLanded);
        assert.isTrue((yield* land(pulledFirst)).alreadyLanded);
        const receipt = Option.getOrThrow(yield* compute.landed(record.computeId));
        assert.equal(receipt.snapshot, refreshed.snapshot);
        assert.equal(receipt.summary, "second reply");
        const oldHostAck = yield* Effect.result(
          compute.ackOutboxEntry({
            resultId: record.computeId,
            hostEnvironmentId: hostId,
          }),
        );
        assert.isTrue(Result.isFailure(oldHostAck));
        assert.equal(
          yield* sh(host, ["show", `${record.resultBranch}:app.ts`]),
          "export const v = 21;",
        );
        assert.equal(yield* sh(host, ["rev-parse", record.resultBranch]), refreshed.snapshot);
        const lateFirstAck = yield* Effect.result(
          compute.ackOutboxEntry({
            resultId: record.computeId,
            hostEnvironmentId: hostId,
            snapshot: firstSnapshot,
            revision: pulledFirst.entry.revision,
          }),
        );
        assert.isTrue(Result.isFailure(lateFirstAck));
        assert.isTrue(yield* fileSystem.exists(worktreePath));
        const completedRuns = yield* Ref.get(runs);
        yield* Ref.set(runs, [...completedRuns, { id: "run:3", ordinal: 3, status: "running" }]);
        const whileRunning = yield* Effect.result(
          compute.ackOutboxEntry({
            resultId: record.computeId,
            hostEnvironmentId: hostId,
            snapshot: refreshed.snapshot,
            revision: pulledSecond.entry.revision,
          }),
        );
        assert.isTrue(Result.isFailure(whileRunning));
        const stalePull = yield* Effect.result(
          compute.pullOutboxEntry({
            resultId: record.computeId,
            hostEnvironmentId: hostId,
          }),
        );
        assert.isTrue(Result.isFailure(stalePull));
        assert.isTrue(yield* fileSystem.exists(worktreePath));
        yield* Ref.set(runs, completedRuns);
        assert.isTrue(
          yield* compute.ackOutboxEntry({
            resultId: record.computeId,
            hostEnvironmentId: hostId,
            snapshot: refreshed.snapshot,
            revision: pulledSecond.entry.revision,
          }),
        );
        assert.isFalse(yield* fileSystem.exists(worktreePath));
        assert.equal(
          (yield* compute.listOutbox()).some(
            (candidate) => candidate.resultId === record.computeId,
          ),
          false,
        );
        assert.isTrue(Option.isNone(yield* compute.forkById(record.computeId)));
        const dirty = {
          ...record,
          computeId: "dirty",
          branch: "compute/dirty",
          resultBranch: "remote/host/dirty",
        };
        yield* sh(box, ["worktree", "add", "-qb", dirty.branch, worktreePath, packedBase.tip]);
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          "dirty\n",
        );
        const file = path.join(worktreePath, "new.ts");
        yield* fileSystem.writeFileString(file, "export const x = 3;\n");
        yield* compute.registerFork(dirty);
        yield* compute.prepareResult(dirty, "completed", "new file");
        const { entry } = yield* compute.pullOutboxEntry({
          resultId: dirty.computeId,
          hostEnvironmentId: hostId,
        });
        assert.equal(
          yield* sh(worktreePath, ["show", `${entry.snapshot}:new.ts`]),
          "export const x = 3;",
        );
        assert.notInclude(
          yield* sh(worktreePath, ["ls-tree", "--name-only", entry.snapshot]),
          ".tess-compute-worktree",
        );
        assert.isTrue(
          yield* compute.ackOutboxEntry({
            resultId: dirty.computeId,
            hostEnvironmentId: hostId,
            snapshot: entry.snapshot,
            revision: entry.revision,
          }),
        );
        assert.equal(yield* fileSystem.readFileString(file), "export const x = 3;\n");
        assert.isTrue(Option.isNone(yield* compute.forkById(dirty.computeId)));
        assert.isEmpty(yield* compute.listOutbox());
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
