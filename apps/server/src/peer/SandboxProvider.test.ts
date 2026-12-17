import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts";
import { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SandboxProvider from "./SandboxProvider.ts";

// The instabox adapter against a fake CLI process: no real instabox binary
// is ever spawned. The fake keeps a mutable box list so provision, the
// filtered-ls confirmations, and removal post-checks all observe the same
// state the service would see from the real CLI.

interface FakeBox {
  readonly id: unknown;
  readonly name: unknown;
  readonly state: unknown;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly userId?: unknown;
}

const isSandboxProviderError = Schema.is(SandboxProvider.SandboxProviderError);
const setup = Effect.gen(function* () {
  const calls = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
  const boxes = yield* Ref.make<ReadonlyArray<FakeBox>>([]);
  const userId = yield* Ref.make(4207);
  const activated = yield* Ref.make(true);
  const truncated = yield* Ref.make(false);
  const useRawLs = yield* Ref.make(false);
  const rawLs = yield* Ref.make<unknown>(null);
  const useGetOverride = yield* Ref.make(false);
  const getOverride = yield* Ref.make<unknown>(null);
  const missingMode = yield* Ref.make<
    "exact" | "wrong-id" | "wrong-text" | "exit-zero" | "stdout" | "truncated" | "process-error"
  >("exact");
  const switchUserOnGet = yield* Ref.make<number | null>(null);
  const failOn = yield* Ref.make("");
  const createAdds = yield* Ref.make(true);
  const createReply = yield* Ref.make<"ok" | "lost" | "account-changed">("ok");
  const rmRemoves = yield* Ref.make(true);
  const nextCreated = yield* Ref.make(1);
  // When held, a filtered ls signals its first arrival and then parks until
  // the test releases it. That pins two concurrent provision calls at the
  // pre-create check instead of letting the first run to completion.
  const holdFilteredLs = yield* Ref.make(false);
  const firstFilteredLs = yield* Deferred.make<undefined, never>();
  const releaseFilteredLs = yield* Deferred.make<undefined, never>();

  const ran = Layer.succeed(VcsProcess.VcsProcess, {
    run: (input) =>
      Effect.gen(function* () {
        const args = [...input.args];
        yield* Ref.update(calls, (seen) => [...seen, args]);
        const succeed = (text: string, stdoutTruncated = false) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: text,
            stderr: "",
            stdoutTruncated,
            stderrTruncated: false,
          });
        const reply = (
          exitCode: number,
          stdout: string,
          stderr: string,
          flags: { readonly stderrTruncated?: boolean } = {},
        ) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(exitCode),
            stdout,
            stderr,
            stdoutTruncated: false,
            stderrTruncated: flags.stderrTruncated ?? false,
          });
        const failProcess = Effect.fail(
          new VcsProcessExitError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            exitCode: 1,
            detail: "SECRET-OUTPUT from instabox",
          }),
        );

        if ((yield* Ref.get(failOn)) !== "" && args[0] === (yield* Ref.get(failOn))) {
          return yield* failProcess;
        }

        if (args[0] === "whoami") {
          return yield* succeed(
            JSON.stringify({
              userId: yield* Ref.get(userId),
              activated: yield* Ref.get(activated),
              token: "SECRET-OUTPUT",
            }),
          );
        }
        if (args[0] === "ls") {
          if (yield* Ref.get(truncated)) return yield* succeed('[{"id":"box-1"', true);
          if (yield* Ref.get(useRawLs))
            return yield* succeed(JSON.stringify(yield* Ref.get(rawLs)));
          const metaIndex = args.indexOf("--meta");
          const metaArg = metaIndex === -1 ? undefined : args[metaIndex + 1];
          if (metaArg !== undefined && (yield* Ref.get(holdFilteredLs))) {
            yield* Deferred.succeed(firstFilteredLs, undefined);
            yield* Deferred.await(releaseFilteredLs);
          }
          const listed = yield* Ref.get(boxes);
          const filtered =
            metaArg === undefined
              ? listed
              : listed.filter((box) => {
                  const separator = metaArg.indexOf("=");
                  return (
                    box.metadata?.[metaArg.slice(0, separator)] === metaArg.slice(separator + 1)
                  );
                });
          return yield* succeed(
            JSON.stringify(
              filtered.map((box) => ({
                ...box,
                secretToken: "SECRET-OUTPUT",
                host: "secret-host",
              })),
            ),
          );
        }
        if (args[0] === "get") {
          const switchTo = yield* Ref.get(switchUserOnGet);
          if (yield* Ref.get(useGetOverride)) {
            if (switchTo !== null) yield* Ref.set(userId, switchTo);
            return yield* succeed(JSON.stringify(yield* Ref.get(getOverride)));
          }
          const wanted = args[1];
          const found = (yield* Ref.get(boxes)).find(
            (box) => String(box.id) === wanted || box.name === wanted,
          );
          if (found === undefined) {
            if (input.allowNonZeroExit === true) {
              if (switchTo !== null) yield* Ref.set(userId, switchTo);
              const mode = yield* Ref.get(missingMode);
              const exact = `instabox: no sandbox with ID or name "${wanted}"\n`;
              switch (mode) {
                case "exact":
                  return yield* reply(1, "", exact);
                case "wrong-id":
                  return yield* reply(1, "", 'instabox: no sandbox with ID or name "box-other"\n');
                case "wrong-text":
                  return yield* reply(1, "", "instabox: no sandbox with that name\n");
                case "exit-zero":
                  return yield* reply(0, "", exact);
                case "stdout":
                  return yield* reply(1, "[]", exact);
                case "truncated":
                  return yield* reply(1, "", exact, { stderrTruncated: true });
                case "process-error":
                  return yield* failProcess;
              }
            }
            return yield* failProcess;
          }
          if (switchTo !== null) yield* Ref.set(userId, switchTo);
          return yield* succeed(
            JSON.stringify({ ...found, secretToken: "SECRET-OUTPUT", host: "secret-host" }),
          );
        }
        if (args[0] === "create") {
          if (yield* Ref.get(createAdds)) {
            const name = args[args.indexOf("--name") + 1] ?? "";
            const metadata: Record<string, string> = {};
            for (let index = 0; index < args.length; index++) {
              if (args[index] === "--meta") {
                const pair = args[index + 1] ?? "";
                const separator = pair.indexOf("=");
                metadata[pair.slice(0, separator)] = pair.slice(separator + 1);
              }
            }
            const created = yield* Ref.get(nextCreated);
            yield* Ref.update(nextCreated, (count) => count + 1);
            yield* Ref.update(boxes, (listed) => [
              ...listed,
              { id: `created-${created}`, name, state: "running", metadata },
            ]);
          }
          const reply = yield* Ref.get(createReply);
          if (reply === "account-changed") yield* Ref.set(userId, 8102);
          if (reply !== "ok") return yield* failProcess;
          return yield* succeed("SECRET-OUTPUT created (no json here)");
        }
        if (args[0] === "rm") {
          if (yield* Ref.get(rmRemoves)) {
            const wanted = args[1];
            yield* Ref.update(boxes, (listed) => listed.filter((box) => String(box.id) !== wanted));
          }
          return yield* succeed("");
        }
        return yield* Effect.die(`unexpected instabox args ${args.join(" ")}`);
      }),
  });

  const base = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-sandbox-provider-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeServices.layer,
    NodeCrypto.layer,
    ran,
  );
  const ctx = yield* Layer.build(
    Layer.mergeAll(base, SandboxProvider.layer.pipe(Layer.provide(base))),
  );
  const service = Context.get(ctx, SandboxProvider.SandboxProvider);
  return {
    service,
    calls,
    boxes,
    userId,
    activated,
    truncated,
    useRawLs,
    rawLs,
    useGetOverride,
    getOverride,
    missingMode,
    switchUserOnGet,
    failOn,
    createAdds,
    createReply,
    rmRemoves,
    holdFilteredLs,
    firstFilteredLs,
    releaseFilteredLs,
  };
});

const callLines = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.map((args) => args.join(" "));

it.effect("keeps the sign of a provider-issued account id throughout the box lifecycle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const s = yield* setup;
      yield* Ref.set(s.userId, -4207);
      assert.deepEqual(yield* s.service.listBoxes(), []);
      yield* Ref.set(s.boxes, [{ id: "box-1", name: "alpha", state: "running", userId: -4207 }]);
      const [box] = yield* s.service.listBoxes();
      assert.equal(box?.accountId, "-4207");
      const remove = (accountId: string) =>
        s.service.removeBox({ accountId, boxId: "box-1", confirmedName: "alpha" });
      assert.equal((yield* Effect.flip(remove("4207"))).stage, "account-mismatch");
      assert.equal((yield* Ref.get(s.boxes)).length, 1);
      yield* remove("-4207");
      assert.deepEqual(yield* s.service.listBoxes(), []);
      for (const invalid of [0, -0.5, -Number.MAX_SAFE_INTEGER - 1]) {
        yield* Ref.set(s.userId, invalid);
        assert.equal((yield* Effect.flip(s.service.listBoxes())).stage, "invalid-output");
      }
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists sanitized boxes bound to the whoami account, and fails whole on bad output", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const s = yield* setup;
      yield* Ref.set(s.boxes, [
        { id: "box-1", name: "alpha", state: "running", userId: 4207 },
        { id: 99, name: "beta", state: "paused" },
      ]);

      const boxes = yield* s.service.listBoxes();
      assert.deepEqual(boxes, [
        {
          provider: "instabox",
          accountId: "4207",
          boxId: "box-1",
          name: "alpha",
          state: "running",
        },
        { provider: "instabox", accountId: "4207", boxId: "99", name: "beta", state: "paused" },
      ]);
      assert.notInclude(JSON.stringify(boxes), "SECRET-OUTPUT");
      assert.notInclude(JSON.stringify(boxes), "secret-host");
      assert.deepEqual(callLines(yield* Ref.get(s.calls)), ["whoami --json", "ls --json"]);

      // Not activated: fail after whoami only, with no provider output in the message.
      yield* Ref.set(s.calls, []);
      yield* Ref.set(s.activated, false);
      const notActivated = yield* Effect.flip(s.service.listBoxes());
      assert.isTrue(isSandboxProviderError(notActivated));
      assert.equal(notActivated.stage, "not-activated");
      assert.include(notActivated.message, "not activated");
      assert.notInclude(notActivated.message, "SECRET-OUTPUT");
      assert.deepEqual(callLines(yield* Ref.get(s.calls)), ["whoami --json"]);
      yield* Ref.set(s.activated, true);

      // One malformed entry fails the whole list instead of being dropped.
      yield* Ref.set(s.useRawLs, true);
      yield* Ref.set(s.rawLs, [
        { id: "box-1", name: "alpha", state: "running" },
        { id: "box-2", name: "broken", secretToken: "SECRET-OUTPUT" },
      ]);
      const malformed = yield* Effect.flip(s.service.listBoxes());
      assert.equal(malformed.stage, "invalid-output");
      assert.notInclude(malformed.message, "SECRET-OUTPUT");
      yield* Ref.set(s.useRawLs, false);

      // Duplicate immutable ids are ambiguous output, never a shortened list.
      yield* Ref.set(s.useRawLs, true);
      yield* Ref.set(s.rawLs, [
        { id: "box-1", name: "alpha", state: "running" },
        { id: "box-1", name: "alpha-copy", state: "running" },
      ]);
      const duplicated = yield* Effect.flip(s.service.listBoxes());
      assert.equal(duplicated.stage, "invalid-output");
      yield* Ref.set(s.useRawLs, false);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "provisions with unique request metadata and confirms by filtered ls, never by create output",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup;

        const box = yield* s.service.provisionBox({ name: "gamma", requestId: "req-123" });
        assert.equal(box.provider, "instabox");
        assert.equal(box.accountId, "4207");
        assert.equal(box.boxId, "created-1");
        assert.equal(box.name, "gamma");
        assert.equal(box.state, "running");
        assert.notInclude(JSON.stringify(box), "SECRET-OUTPUT");

        const seen = yield* Ref.get(s.calls);
        const createCall = seen.find((args) => args[0] === "create")!;
        assert.deepEqual(createCall, [
          "create",
          "--name",
          "gamma",
          "--meta",
          "tess-sandbox-request=req-123",
          "--no-vault",
        ]);
        assert.isFalse(createCall.includes("--json"));
        assert.isTrue(
          seen.some((args) => args.join(" ") === "ls --json --meta tess-sandbox-request=req-123"),
        );

        // A retry with the same request id adopts the created box: no second create.
        const retried = yield* s.service.provisionBox({ name: "gamma", requestId: "req-123" });
        assert.equal(retried.boxId, box.boxId);
        assert.equal((yield* Ref.get(s.calls)).filter((args) => args[0] === "create").length, 1);

        // Invalid inputs fail before any CLI call.
        yield* Ref.set(s.calls, []);
        for (const input of [
          { name: "-dash-first" },
          { name: "x".repeat(65) },
          { name: "fine-name", requestId: "bad id with spaces" },
        ]) {
          const invalid = yield* Effect.flip(s.service.provisionBox(input));
          assert.equal(invalid.stage, "invalid-input");
        }
        assert.deepEqual(yield* Ref.get(s.calls), []);

        // Create output is ignored: a box that never appears in the filtered
        // ls is a confirmation failure, with nothing from create in the message.
        yield* Ref.set(s.createAdds, false);
        const unconfirmed = yield* Effect.flip(
          s.service.provisionBox({ name: "ghost", requestId: "req-ghost" }),
        );
        assert.equal(unconfirmed.stage, "confirmation-failed");
        assert.notInclude(unconfirmed.message, "SECRET-OUTPUT");
        yield* Ref.set(s.createAdds, true);

        // An omitted request id is generated as a uuid meta value.
        yield* Ref.set(s.calls, []);
        const generated = yield* s.service.provisionBox({ name: "delta" });
        assert.equal(generated.name, "delta");
        const generatedCreate = (yield* Ref.get(s.calls)).find((args) => args[0] === "create")!;
        assert.match(generatedCreate.join(" "), /tess-sandbox-request=[0-9a-f-]{36}/);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "recovers a lost create response only from a single matching purchase on the same account",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup;
        const input = { name: "sandbox", requestId: "d14b23e9-5607-4a3f-be03-ff9ed0805d91" };
        yield* Ref.set(s.createReply, "lost");
        const receipt = yield* s.service.provisionBox(input);
        assert.equal(receipt.boxId, "created-1");
        assert.equal(receipt.accountId, "4207");
        assert.notInclude(JSON.stringify(receipt), input.requestId);
        const lookup = `ls --json --meta tess-sandbox-request=${input.requestId}`;
        assert.deepEqual(callLines(yield* Ref.get(s.calls)).slice(-2), ["whoami --json", lookup]);
        assert.deepEqual(yield* s.service.provisionBox(input), receipt);
        const creates = () =>
          Ref.get(s.calls).pipe(
            Effect.map((requests) => requests.filter((args) => args[0] === "create").length),
          );
        assert.equal(yield* creates(), 1);

        yield* Ref.set(s.createReply, "account-changed");
        const switched = yield* Effect.flip(
          s.service.provisionBox({ ...input, requestId: "req-new" }),
        );
        assert.equal(switched.stage, "account-mismatch");
        assert.equal(yield* creates(), 2);
        yield* Ref.set(s.createReply, "lost");
        yield* Ref.set(s.createAdds, false);
        const missing = yield* Effect.flip(
          s.service.provisionBox({ ...input, requestId: "req-lost" }),
        );
        assert.equal(missing.stage, "process-failed");
        assert.notInclude(JSON.stringify(missing), "SECRET-OUTPUT");
        assert.equal(yield* creates(), 3);

        yield* Ref.set(s.useRawLs, true);
        yield* Ref.set(s.rawLs, [
          {
            id: "m_0123456789abcdefghijklmnop",
            name: input.name,
            state: "running",
            metadata: { "tess-sandbox-request": "another-request" },
          },
        ]);
        const unrelated = yield* Effect.flip(s.service.provisionBox(input));
        assert.equal(unrelated.stage, "confirmation-failed");
        const normalized = {
          id: "m_0123456789abcdefghijklmnop",
          name: "my-box",
          state: "running",
          metadata: { "tess-sandbox-request": input.requestId },
        };
        yield* Ref.set(s.rawLs, [normalized]);
        const renamed = yield* Effect.flip(s.service.provisionBox({ ...input, name: "My Box" }));
        assert.equal(renamed.stage, "confirmation-failed");
        assert.equal(yield* creates(), 3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("coalesces simultaneous provision retries with the same request id into one create", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const s = yield* setup;
      yield* Ref.set(s.holdFilteredLs, true);

      // Both calls start before the fake provider releases the first lookup.
      const first = yield* Effect.forkChild(
        s.service.provisionBox({ name: "gamma", requestId: "req-concurrent" }),
      );
      yield* Deferred.await(s.firstFilteredLs);
      const second = yield* Effect.forkChild(
        s.service.provisionBox({ name: "gamma", requestId: "req-concurrent" }),
        { startImmediately: true },
      );
      yield* Deferred.succeed(s.releaseFilteredLs, undefined);

      const firstBox = yield* Fiber.join(first);
      const secondBox = yield* Fiber.join(second);
      assert.equal(secondBox.boxId, firstBox.boxId);
      assert.equal(secondBox.name, "gamma");
      assert.equal((yield* Ref.get(s.calls)).filter((args) => args[0] === "create").length, 1);
      assert.equal((yield* Ref.get(s.boxes)).length, 1);

      // The same request id under a different name is not adopted.
      const mismatched = yield* Effect.flip(
        s.service.provisionBox({ name: "other", requestId: "req-concurrent" }),
      );
      assert.equal(mismatched.stage, "confirmation-failed");
      assert.equal((yield* Ref.get(s.calls)).filter((args) => args[0] === "create").length, 1);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "shares one failed attempt between simultaneous provision retries with the same request id",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup;
        yield* Ref.set(s.createAdds, false);
        yield* Ref.set(s.holdFilteredLs, true);
        const first = yield* Effect.forkChild(
          s.service.provisionBox({ name: "ghost", requestId: "req-concurrent" }),
        );
        yield* Deferred.await(s.firstFilteredLs);
        const second = yield* Effect.forkChild(
          s.service.provisionBox({ name: "ghost", requestId: "req-concurrent" }),
          { startImmediately: true },
        );
        yield* Deferred.succeed(s.releaseFilteredLs, undefined);

        const firstError = yield* Effect.flip(Fiber.join(first));
        const secondError = yield* Effect.flip(Fiber.join(second));
        assert.equal(firstError.stage, "confirmation-failed");
        assert.equal(secondError.stage, "confirmation-failed");
        assert.equal((yield* Ref.get(s.calls)).filter((args) => args[0] === "create").length, 1);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "removes only by fetched immutable id on the exact account, and refuses every doubt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup;
        const seed = [
          { id: "box-1", name: "alpha", state: "running" },
          { id: "box-2", name: "beta", state: "mystery-state" },
        ];
        yield* Ref.set(s.boxes, seed);

        // Happy path: whoami -> ls -> get <fetched id> -> rm <fetched id> -> ls.
        const removed = yield* s.service.removeBox({
          accountId: "4207",
          boxId: "box-1",
          confirmedName: "alpha",
        });
        assert.deepEqual(removed, {
          provider: "instabox",
          accountId: "4207",
          boxId: "box-1",
          name: "alpha",
          state: "running",
        });
        const lines = callLines(yield* Ref.get(s.calls));
        assert.deepEqual(lines, [
          "whoami --json",
          "ls --json",
          "get box-1 --json",
          "rm box-1",
          "whoami --json",
          "ls --json",
        ]);
        assert.isFalse(lines.some((line) => line.includes("--no-wait")));

        const rmCalls = () =>
          Ref.get(s.calls).pipe(Effect.map((seen) => seen.filter((a) => a[0] === "rm")));

        // A name is not an id: it matches nothing in the fetched list.
        yield* Ref.set(s.calls, []);
        const byName = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "beta", confirmedName: "beta" }),
        );
        assert.equal(byName.stage, "not-found");
        assert.deepEqual(yield* rmCalls(), []);

        // Unknown provider state refuses removal.
        const unknownState = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-2", confirmedName: "beta" }),
        );
        assert.equal(unknownState.stage, "state-unknown");
        assert.deepEqual(yield* rmCalls(), []);

        // The expected account must match whoami exactly, before any ls.
        yield* Ref.set(s.calls, []);
        const wrongAccount = yield* Effect.flip(
          s.service.removeBox({ accountId: "9999", boxId: "box-2", confirmedName: "beta" }),
        );
        assert.equal(wrongAccount.stage, "account-mismatch");
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), ["whoami --json"]);

        // A partial/malformed list grounds no removal.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.useRawLs, true);
        yield* Ref.set(s.rawLs, [{ id: "box-2", name: "beta" }]);
        const partial = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-2", confirmedName: "beta" }),
        );
        assert.equal(partial.stage, "invalid-output");
        assert.deepEqual(yield* rmCalls(), []);
        yield* Ref.set(s.useRawLs, false);

        // Truncated ls output is partial by definition.
        yield* Ref.set(s.truncated, true);
        const truncated = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-2", confirmedName: "beta" }),
        );
        assert.equal(truncated.stage, "invalid-output");
        assert.deepEqual(yield* rmCalls(), []);
        yield* Ref.set(s.truncated, false);

        // get disagreeing with ls on the name grounds no removal.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.boxes, seed);
        yield* Ref.set(s.useGetOverride, true);
        yield* Ref.set(s.getOverride, { id: "box-1", name: "someone-else", state: "running" });
        const disagreeing = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(disagreeing.stage, "confirmation-failed");
        assert.deepEqual(yield* rmCalls(), []);
        yield* Ref.set(s.useGetOverride, false);

        // A rename after the caller's confirmation refuses at the list inside
        // removeBox itself, before any get: list and get agreeing with each
        // other on the new name is not enough.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.boxes, [{ id: "box-1", name: "renamed", state: "running" }]);
        const renamedAtList = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(renamedAtList.stage, "confirmation-failed");
        assert.notInclude(renamedAtList.message, "renamed");
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), ["whoami --json", "ls --json"]);
        assert.deepEqual(yield* rmCalls(), []);

        // A rename between the list and the get refuses at the get, the last
        // identity check before rm.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.boxes, seed);
        yield* Ref.set(s.useGetOverride, true);
        yield* Ref.set(s.getOverride, { id: "box-1", name: "renamed", state: "running" });
        const renamedAtGet = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(renamedAtGet.stage, "confirmation-failed");
        assert.deepEqual(yield* rmCalls(), []);

        // get naming a different immutable id refuses, even under the
        // confirmed name.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.getOverride, { id: "box-other", name: "alpha", state: "running" });
        const changedId = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(changedId.stage, "confirmation-failed");
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), [
          "whoami --json",
          "ls --json",
          "get box-1 --json",
        ]);
        assert.deepEqual(yield* rmCalls(), []);

        // get naming a different account refuses: its owner fields must be
        // this account or the entry is unverifiable.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.getOverride, {
          id: "box-1",
          name: "alpha",
          state: "running",
          userId: 9999,
        });
        const changedAccount = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(changedAccount.stage, "invalid-output");
        assert.deepEqual(yield* rmCalls(), []);
        yield* Ref.set(s.useGetOverride, false);

        // An out-of-bounds confirmed name fails before any CLI call.
        yield* Ref.set(s.calls, []);
        for (const confirmedName of ["", "   ", "x".repeat(129), "bad\nname"]) {
          const invalid = yield* Effect.flip(
            s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName }),
          );
          assert.equal(invalid.stage, "invalid-input");
          assert.notInclude(invalid.message, "bad");
        }
        assert.deepEqual(yield* Ref.get(s.calls), []);

        // A CLI failure is reported by stage only: no output survives into the error.
        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.failOn, "rm");
        const failed = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(failed.stage, "process-failed");
        assert.notInclude(failed.message, "SECRET-OUTPUT");
        assert.notInclude(JSON.stringify(failed), "SECRET-OUTPUT");
        yield* Ref.set(s.failOn, "");

        // rm returning while the box is still listed is unconfirmed, loudly.
        yield* Ref.set(s.rmRemoves, false);
        const unconfirmed = yield* Effect.flip(
          s.service.removeBox({ accountId: "4207", boxId: "box-1", confirmedName: "alpha" }),
        );
        assert.equal(unconfirmed.stage, "removal-unconfirmed");
        yield* Ref.set(s.rmRemoves, true);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "confirms a missing immutable id only from the exact CLI response on the same account",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup;
        yield* Ref.set(s.userId, -4207);
        assert.isTrue(yield* s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }));
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), [
          "whoami --json",
          "get box-1 --json",
          "whoami --json",
        ]);

        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.boxes, [{ id: "box-1", name: "alpha", state: "running", userId: -4207 }]);
        assert.isFalse(yield* s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }));
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), [
          "whoami --json",
          "get box-1 --json",
          "whoami --json",
        ]);

        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.boxes, []);
        const wrongAccount = yield* Effect.flip(
          s.service.confirmMissingBox({ accountId: "4207", boxId: "box-1" }),
        );
        assert.equal(wrongAccount.stage, "account-mismatch");
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), ["whoami --json"]);

        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.switchUserOnGet, 8102);
        const switched = yield* Effect.flip(
          s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }),
        );
        assert.equal(switched.stage, "account-mismatch");
        assert.deepEqual(callLines(yield* Ref.get(s.calls)), [
          "whoami --json",
          "get box-1 --json",
          "whoami --json",
        ]);
        yield* Ref.set(s.switchUserOnGet, null);
        yield* Ref.set(s.userId, -4207);

        for (const [mode, stage] of [
          ["wrong-id", "process-failed"],
          ["wrong-text", "process-failed"],
          ["exit-zero", "invalid-output"],
          ["stdout", "invalid-output"],
          ["truncated", "invalid-output"],
          ["process-error", "process-failed"],
        ] as const) {
          yield* Ref.set(s.calls, []);
          yield* Ref.set(s.missingMode, mode);
          const error = yield* Effect.flip(
            s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }),
          );
          assert.equal(error.stage, stage);
          assert.notInclude(error.message, "SECRET-OUTPUT");
          assert.notInclude(JSON.stringify(error), "SECRET-OUTPUT");
        }
        yield* Ref.set(s.missingMode, "exact");

        yield* Ref.set(s.calls, []);
        yield* Ref.set(s.useGetOverride, true);
        yield* Ref.set(s.getOverride, { bad: true });
        const malformed = yield* Effect.flip(
          s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }),
        );
        assert.equal(malformed.stage, "invalid-output");
        yield* Ref.set(s.getOverride, {
          id: "box-other",
          name: "alpha",
          state: "running",
          userId: -4207,
        });
        const differentId = yield* Effect.flip(
          s.service.confirmMissingBox({ accountId: "-4207", boxId: "box-1" }),
        );
        assert.equal(differentId.stage, "confirmation-failed");
        yield* Ref.set(s.useGetOverride, false);

        yield* Ref.set(s.calls, []);
        for (const input of [
          { accountId: "-4207", boxId: "bad id" },
          { accountId: "0", boxId: "box-1" },
        ]) {
          const invalid = yield* Effect.flip(s.service.confirmMissingBox(input));
          assert.equal(invalid.stage, "invalid-input");
        }
        assert.deepEqual(yield* Ref.get(s.calls), []);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
