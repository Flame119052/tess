// oxlint-disable effecttsgo/node-builtin-import -- The cleanup fixture builds a temporary copy of the old filesystem layout.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { removeConnectState } from "./connectCleanup.ts";

const temporaryStateDir = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-connect-cleanup-"))),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
);

const directoryExists = (directory: string) =>
  Effect.promise(() =>
    NodeFSP.stat(directory).then(
      (info) => info.isDirectory(),
      () => false,
    ),
  );

describe("removeConnectState", () => {
  it.effect("removes the account cache the desktop sign-in left behind", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryStateDir;
      const clerkDir = NodePath.join(stateDir, "clerk");
      yield* Effect.promise(() => NodeFSP.mkdir(clerkDir, { recursive: true }));
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(clerkDir, "account.json"), "{}"));

      yield* removeConnectState(stateDir);

      expect(yield* directoryExists(clerkDir)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps other state and works with no account cache", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryStateDir;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(NodePath.join(stateDir, "statev2.sqlite"), "kept");
      // The relay client ledger owns its own directory; a cleanup run must not disturb it.
      const relayClients = NodePath.join(stateDir, "relay-clients");
      yield* Effect.promise(() => NodeFSP.mkdir(relayClients, { recursive: true }));

      yield* removeConnectState(stateDir);
      yield* removeConnectState(stateDir);

      expect(yield* fileSystem.readFileString(NodePath.join(stateDir, "statev2.sqlite"))).toBe(
        "kept",
      );
      expect(yield* directoryExists(relayClients)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
