import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts";
import { ChildProcessSpawner } from "effect/process";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CloudBuildService from "./CloudBuildService.ts";

// The cloud lane against a fake gh: dispatch pins commit, profile, and the
// workflow digest; the result is trusted only when the artifact's payload
// digest matches its logs.

const isCloudBuildError = Schema.is(CloudBuildService.CloudBuildError);
const commit = "a".repeat(40);
const logsText = "typecheck passed\n";
const trustedWorkflowText = "name: machine-cloud-build\non:\n  workflow_dispatch:\n";

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const calls = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
  const verifyOk = yield* Ref.make(true);
  const viewConclusion = yield* Ref.make("success");
  const viewStatus = yield* Ref.make("completed");
  const artifactCommit = yield* Ref.make(commit);
  const commitPushed = yield* Ref.make(true);
  const workflowAtCommitDiffers = yield* Ref.make(false);
  const existingRequestId = yield* Ref.make<string | null>(null);
  const existingHeadBranch = yield* Ref.make("main");
  const existingDuplicate = yield* Ref.make(false);
  const listFails = yield* Ref.make(false);
  const digestSvc = yield* Digest.Digest;
  const logsDigest = Hex.encode(
    yield* digestSvc.digest(Digest.sha256, new TextEncoder().encode(logsText)),
  );
  const trustedDigest = Hex.encode(
    yield* digestSvc.digest(Digest.sha256, new TextEncoder().encode(trustedWorkflowText)),
  );
  const ran = Layer.succeed(VcsProcess.VcsProcess, {
    run: (input) =>
      Effect.gen(function* () {
        const args = [...input.args];
        yield* Ref.update(calls, (seen) => [...seen, args]);
        const stdout = (text: string) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: text,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        if (args[0] === "repo") {
          return yield* stdout(
            JSON.stringify({
              nameWithOwner: "owner/repo",
              defaultBranchRef: { name: "main" },
            }),
          );
        }
        if (args[0] === "api") {
          const route = args[1] ?? "";
          if (route.includes("/commits/")) {
            return yield* stdout((yield* Ref.get(commitPushed)) ? `${commit}\n` : "");
          }
          if (route.includes("/contents/")) {
            const differs =
              route.includes(`ref=${commit}`) && (yield* Ref.get(workflowAtCommitDiffers));
            return yield* stdout(differs ? "name: some other workflow\n" : trustedWorkflowText);
          }
          return yield* Effect.die(`unexpected gh api route ${route}`);
        }
        if (args[0] === "workflow") return yield* stdout("");
        if (args[0] === "run" && args[1] === "list") {
          if (yield* Ref.get(listFails)) {
            return yield* new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 1,
              detail: "gh list failed",
            });
          }
          const seen = yield* Ref.get(calls);
          const dispatchedArgs =
            seen.filter((candidate) => candidate[0] === "workflow").at(-1) ?? [];
          const requestArg = dispatchedArgs.find((arg) => arg.startsWith("request_id=")) ?? "";
          const requestId = requestArg.slice("request_id=".length);
          const bound = {
            headSha: commit,
            event: "workflow_dispatch",
            workflowName: "machine-cloud-build",
          };
          const runs = [
            {
              databaseId: 7,
              displayTitle: "cloud somebody-else",
              url: "https://example/7-other",
              status: "completed",
              headBranch: "main",
              ...bound,
            },
            {
              databaseId: 42,
              displayTitle: `cloud ${requestId}`,
              url: "https://example/42",
              status: "queued",
              headBranch: "main",
              ...bound,
            },
          ];
          const priorId = yield* Ref.get(existingRequestId);
          if (priorId !== null) {
            const priorBranch = yield* Ref.get(existingHeadBranch);
            runs.push({
              databaseId: 99,
              displayTitle: `cloud ${priorId}`,
              url: "https://example/99",
              status: "in_progress",
              headBranch: priorBranch,
              ...bound,
            });
            if (yield* Ref.get(existingDuplicate)) {
              runs.push({
                databaseId: 100,
                displayTitle: `cloud ${priorId}`,
                url: "https://example/100",
                status: "queued",
                headBranch: priorBranch,
                ...bound,
              });
            }
          }
          return yield* stdout(JSON.stringify(runs));
        }
        if (args[0] === "run" && args[1] === "view") {
          const conclusion = yield* Ref.get(viewConclusion);
          const status = yield* Ref.get(viewStatus);
          return yield* stdout(JSON.stringify({ status, conclusion, url: "https://example/42" }));
        }
        if (args[0] === "run" && args[1] === "cancel") return yield* stdout("");
        if (args[0] === "run" && args[1] === "download") {
          const dirIndex = args.indexOf("--dir");
          const dir = args[dirIndex + 1]!;
          const ok = yield* Ref.get(verifyOk);
          const resultCommit = yield* Ref.get(artifactCommit);
          yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
          yield* fileSystem
            .writeFileString(
              path.join(dir, "result.json"),
              `${JSON.stringify({
                conclusion: "success",
                payloadSha256: ok ? logsDigest : "0".repeat(64),
                commit: resultCommit,
                profile: "check",
              })}\n`,
            )
            .pipe(Effect.orDie);
          yield* fileSystem
            .writeFileString(path.join(dir, "logs.txt"), logsText)
            .pipe(Effect.orDie);
          return yield* stdout("");
        }
        return yield* Effect.die(`unexpected gh args ${args.join(" ")}`);
      }),
  });
  const base = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-cloud-build-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeServices.layer,
    NodeCrypto.layer,
    ran,
  );
  const ctx = yield* Layer.build(
    Layer.mergeAll(base, CloudBuildService.layer.pipe(Layer.provide(base))),
  );
  const service = Context.get(ctx, CloudBuildService.CloudBuildService);
  return {
    service,
    calls,
    verifyOk,
    viewConclusion,
    viewStatus,
    artifactCommit,
    commitPushed,
    workflowAtCommitDiffers,
    existingRequestId,
    existingHeadBranch,
    existingDuplicate,
    listFails,
    trustedDigest,
    stateDir: Context.get(ctx, ServerConfig.ServerConfig).stateDir,
  };
});

it.effect("dispatches the pinned workflow and verifies the result artifact", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const {
        service,
        calls,
        verifyOk,
        viewConclusion,
        viewStatus,
        artifactCommit,
        commitPushed,
        workflowAtCommitDiffers,
        existingRequestId,
        existingHeadBranch,
        existingDuplicate,
        listFails,
        trustedDigest,
        stateDir,
      } = yield* setup;
      const dispatched = yield* service.dispatch({
        repoDir: "/repo",
        commit,
        profile: "check",
        workflowSha256: "c".repeat(64),
      });
      assert.equal(dispatched.runId, 42);
      assert.equal(dispatched.url, "https://example/42");
      const seen = yield* Ref.get(calls);
      const workflowCall = seen.find((args) => args[0] === "workflow")!;
      assert.include(workflowCall.join(" "), `commit=${commit}`);
      assert.include(workflowCall.join(" "), "profile=check");
      assert.include(workflowCall.join(" "), `workflow_sha256=${"c".repeat(64)}`);
      assert.match(workflowCall.join(" "), /request_id=[0-9a-f-]{36}/);
      assert.include(workflowCall.join(" "), "--ref main");
      const listCall = seen.find((args) => args[0] === "run" && args[1] === "list")!;
      assert.include(listCall.join(" "), "--limit 100");

      yield* service.cancel(42, "/repo");
      assert.equal((yield* Ref.get(calls)).at(-1)?.join(" "), "run cancel 42");

      const result = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.equal(result.conclusion, "success");
      assert.isTrue(result.verified);
      assert.include(result.summary, "typecheck passed");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      assert.isFalse(yield* fileSystem.exists(path.join(stateDir, "compute", "cloud", "42")));
      assert.include(result.summary, "download check only");

      // GitHub's conclusion is the pass/fail bit even when the artifact's
      // own hash checks out: a failed run whose artifact says success is a failure.
      yield* Ref.set(viewConclusion, "failure");
      const failedRun = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.equal(failedRun.conclusion, "failure");
      assert.isTrue(failedRun.verified);
      yield* Ref.set(viewConclusion, "success");

      // A tampered payload digest is reported unverified, log tail withheld.
      yield* Ref.set(verifyOk, false);
      const tampered = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.isFalse(tampered.verified);
      assert.notInclude(tampered.summary, "typecheck passed");
      yield* Ref.set(verifyOk, true);

      // A self-consistent artifact for a different commit than the one
      // dispatched is not verified delivery for this run, tail withheld.
      yield* Ref.set(artifactCommit, "b".repeat(40));
      const mismatched = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.isFalse(mismatched.verified);
      assert.notInclude(mismatched.summary, "typecheck passed");
      assert.include(mismatched.summary, "different commit");
      yield* Ref.set(artifactCommit, commit);

      // A waited-too-long run is cancelled on GitHub and reported with its
      // url, not left burning runner time with no waiter.
      yield* Ref.set(viewStatus, "in_progress");
      const callsBeforeTimeout = (yield* Ref.get(calls)).length;
      const timedOut = yield* service.awaitResult(42, { timeoutMs: 0, repoDir: "/repo" });
      assert.equal(timedOut.conclusion, "timed_out");
      assert.equal(timedOut.url, "https://example/42");
      assert.isFalse(timedOut.verified);
      const timeoutCalls = (yield* Ref.get(calls)).slice(callsBeforeTimeout);
      assert.isTrue(timeoutCalls.some((args) => args.join(" ") === "run cancel 42"));
      yield* Ref.set(viewStatus, "completed");

      // Malformed dispatch inputs fail before any gh dispatch.
      const callsBeforeInvalid = (yield* Ref.get(calls)).length;
      const badCommit = yield* Effect.flip(
        service.dispatch({
          repoDir: "/repo",
          commit: "not-a-sha",
          profile: "check",
          workflowSha256: "c".repeat(64),
        }),
      );
      assert.isTrue(isCloudBuildError(badCommit));
      assert.include(badCommit.message, "commit");
      const badProfile = yield* Effect.flip(
        service.dispatch({
          repoDir: "/repo",
          commit,
          profile: "rm -rf" as CloudBuildService.CloudProfile,
          workflowSha256: "c".repeat(64),
        }),
      );
      assert.include(badProfile.message, "profile");
      assert.equal(
        (yield* Ref.get(calls)).slice(callsBeforeInvalid).some((args) => args[0] === "workflow"),
        false,
      );

      // Prepare pins the trusted default-branch workflow and proves the
      // commit is pushed before anything is dispatched.
      const prepared = yield* service.prepare({ repoDir: "/repo", commit });
      assert.equal(prepared.defaultBranch, "main");
      assert.equal(prepared.workflowSha256, trustedDigest);

      yield* Ref.set(commitPushed, false);
      const notPushed = yield* Effect.flip(service.prepare({ repoDir: "/repo", commit }));
      assert.include(notPushed.message, "not pushed");
      yield* Ref.set(commitPushed, true);

      // A workflow file at the commit that differs from the trusted
      // default-branch copy fails closed in prepare, before dispatch.
      yield* Ref.set(workflowAtCommitDiffers, true);
      const callsBeforeDiffering = (yield* Ref.get(calls)).length;
      const differing = yield* Effect.flip(service.prepare({ repoDir: "/repo", commit }));
      assert.include(differing.message, "differs from the trusted");
      assert.equal(
        (yield* Ref.get(calls)).slice(callsBeforeDiffering).some((args) => args[0] === "workflow"),
        false,
      );
      yield* Ref.set(workflowAtCommitDiffers, false);

      // Dispatch always executes the default branch's workflow; the commit
      // (here one from a non-default branch) travels as an exact-SHA input,
      // with the caller's deterministic hashed request id for attribution.
      const branchDispatch = yield* service.dispatch({
        repoDir: "/repo",
        commit,
        profile: "tests",
        workflowSha256: trustedDigest,
        requestId: "11111111-2222-4333-8444-555555555555",
      });
      assert.equal(branchDispatch.runId, 42);
      const branchCall = (yield* Ref.get(calls)).filter((args) => args[0] === "workflow").at(-1)!;
      assert.include(branchCall.join(" "), "--ref main");
      assert.notInclude(branchCall.join(" "), "feature/cloud-lane");
      assert.include(branchCall.join(" "), "request_id=11111111-2222-4333-8444-555555555555");
      assert.include(branchCall.join(" "), "profile=tests");
      assert.include(branchCall.join(" "), `commit=${commit}`);

      // Safe reuse: a run already dispatched under this exact request id
      // (for example by an attempt that crashed before recording) is
      // returned as-is — bound to the trusted workflow on the default
      // branch — and nothing new is dispatched.
      yield* Ref.set(existingRequestId, "reuse0001");
      const callsBeforeReuse = (yield* Ref.get(calls)).length;
      const reused = yield* service.dispatch({
        repoDir: "/repo",
        commit,
        profile: "tests",
        workflowSha256: trustedDigest,
        requestId: "reuse0001",
      });
      assert.equal(reused.runId, 99);
      assert.equal(reused.url, "https://example/99");
      assert.equal(
        (yield* Ref.get(calls)).slice(callsBeforeReuse).some((args) => args[0] === "workflow"),
        false,
      );

      // Several exact matches, an unbound title match, and an unreadable
      // list all fail closed without dispatching a duplicate.
      yield* Ref.set(existingDuplicate, true);
      const callsBeforeAmbiguous = (yield* Ref.get(calls)).length;
      const ambiguous = yield* Effect.flip(
        service.dispatch({
          repoDir: "/repo",
          commit,
          profile: "tests",
          workflowSha256: trustedDigest,
          requestId: "reuse0001",
        }),
      );
      assert.include(ambiguous.message, "multiple cloud runs");
      yield* Ref.set(existingDuplicate, false);

      yield* Ref.set(existingHeadBranch, "feature/someone-elses-branch");
      const unbound = yield* Effect.flip(
        service.dispatch({
          repoDir: "/repo",
          commit,
          profile: "tests",
          workflowSha256: trustedDigest,
          requestId: "reuse0001",
        }),
      );
      assert.include(unbound.message, "not bound to the trusted");
      yield* Ref.set(existingHeadBranch, "main");
      yield* Ref.set(existingRequestId, null);

      yield* Ref.set(listFails, true);
      const uncertain = yield* Effect.flip(
        service.dispatch({
          repoDir: "/repo",
          commit,
          profile: "tests",
          workflowSha256: trustedDigest,
          requestId: "uncertain1",
        }),
      );
      assert.include(uncertain.message, "refusing to dispatch a duplicate");
      yield* Ref.set(listFails, false);
      assert.equal(
        (yield* Ref.get(calls)).slice(callsBeforeAmbiguous).some((args) => args[0] === "workflow"),
        false,
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("the cloud workflow takes inputs by env, validates the commit, and pins actions", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workflow = yield* fileSystem.readFileString(
      path.join(process.cwd(), ".github/workflows/machine-cloud-build.yml"),
    );
    // No input expression is interpolated into a shell script.
    const runBlocks = workflow.split(/\n\s*- name: /).slice(1);
    for (const block of runBlocks) {
      const runAt = block.search(/^\s+run: \|/m);
      if (runAt === -1) continue;
      assert.notInclude(block.slice(runAt), "${{ inputs.");
      assert.notInclude(block.slice(runAt), "${{ steps.");
    }
    assert.include(workflow, "INPUT_COMMIT:");
    assert.include(workflow, "INPUT_REQUEST_ID:");
    assert.include(workflow, "grep -Eq '^[0-9a-f]{40}$'");
    assert.include(workflow, "run-name:");
    assert.include(workflow, "request_id");
    assert.include(workflow, "actions: write");
    assert.include(workflow, "--ignore-scripts");
    assert.match(workflow, /actions\/checkout@[0-9a-f]{40}/);
    assert.match(workflow, /actions\/setup-node@[0-9a-f]{40}/);
    assert.match(workflow, /actions\/upload-artifact@[0-9a-f]{40}/);
    assert.include(workflow, 'echo "$code" > exit.txt');
    assert.include(workflow, "does not bind what GitHub executes");
    // Each dispatch is its own concurrency group: a group shared by commit
    // and profile silently cancels a pending run when the next one arrives.
    assert.include(workflow, "group: machine-cloud-build-${{ inputs.request_id }}");
    assert.include(workflow, "persist-credentials: false");
    // Matches the caller's 30-minute waiter in RemoteDelegation, so a run
    // whose waiter died cannot burn runner time far past the wait.
    assert.include(workflow, "timeout-minutes: 30");
    assert.include(workflow, "grep -Eq '^[0-9a-f]{64}$'");
    assert.include(workflow, "test -f logs.txt || : > logs.txt");
  }).pipe(Effect.provide(NodeServices.layer)),
);
