import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CloudBuildService from "./CloudBuildService.ts";

// The cloud lane against a fake gh: dispatch pins commit, profile, and the
// workflow digest; the result is trusted only when the artifact's payload
// digest matches its logs.

const commit = "a".repeat(40);
const logsText = "typecheck passed\n";

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const calls = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
  const verifyOk = yield* Ref.make(true);
  const digestSvc = yield* Digest.Digest;
  const logsDigest = Hex.encode(
    yield* digestSvc.digest(Digest.sha256, new TextEncoder().encode(logsText)),
  );
  const ran = Layer.mock(VcsProcess.VcsProcess)({
    run: (input) =>
      Effect.gen(function* () {
        const args = [...input.args];
        yield* Ref.update(calls, (seen) => [...seen, args]);
        const stdout = (text: string) =>
          Effect.succeed({
            command: "gh",
            args: input.args,
            cwd: input.cwd,
            exitCode: 0,
            stdout: text,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            durationMs: 1,
          } as never);
        if (args[0] === "workflow") return yield* stdout("");
        if (args[0] === "run" && args[1] === "list") {
          return yield* stdout(
            JSON.stringify([
              {
                databaseId: 7,
                headSha: "b".repeat(40),
                url: "https://example/7-other",
                status: "completed",
              },
              { databaseId: 42, headSha: commit, url: "https://example/42", status: "queued" },
            ]),
          );
        }
        if (args[0] === "run" && args[1] === "view") {
          return yield* stdout(
            JSON.stringify({
              status: "completed",
              conclusion: "success",
              url: "https://example/42",
            }),
          );
        }
        if (args[0] === "run" && args[1] === "download") {
          const dirIndex = args.indexOf("--dir");
          const dir = args[dirIndex + 1]!;
          const ok = yield* Ref.get(verifyOk);
          yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
          yield* fileSystem
            .writeFileString(
              path.join(dir, "result.json"),
              `${JSON.stringify({
                conclusion: "success",
                payloadSha256: ok ? logsDigest : "0".repeat(64),
                commit,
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
  return { service, calls, verifyOk };
});

it.effect("dispatches the pinned workflow and verifies the result artifact", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { service, calls, verifyOk } = yield* setup;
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

      const result = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.equal(result.conclusion, "success");
      assert.isTrue(result.verified);
      assert.include(result.summary, "typecheck passed");
      assert.include(result.summary, "artifact digest verified");

      // A tampered payload digest is reported unverified, log tail withheld.
      yield* Ref.set(verifyOk, false);
      const tampered = yield* service.awaitResult(42, {
        timeoutMs: 60_000,
        repoDir: "/repo",
      });
      assert.isFalse(tampered.verified);
      assert.notInclude(tampered.summary, "typecheck passed");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
