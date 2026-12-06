import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The migration test proves POSIX rename semantics for an open descriptor.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The migration test proves POSIX rename semantics for an open descriptor.
import * as NodeFS from "node:fs";

import { migrateDefaultHome } from "./homeMigration.ts";
import { holdServerOwnershipLock } from "./serverOwnership.ts";

const closeQuietly = (descriptor: number) => {
  try {
    NodeFS.closeSync(descriptor);
  } catch {
    // The success path closes it first.
  }
};

const git = (...args: readonly string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

it.effect("moves the default home beneath open files and live worktree paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tess-home-migration-" });
    const legacy = path.join(home, ".t3");
    const current = path.join(home, ".tess");
    const openFile = path.join(legacy, "userdata", "statev2.sqlite");
    yield* fs.makeDirectory(path.dirname(openFile), { recursive: true });
    yield* fs.writeFileString(openFile, "before");
    const descriptor = NodeFS.openSync(openFile, "r+");

    const repository = path.join(home, "repository");
    const worktree = path.join(legacy, "worktrees", "repository", "checkout");
    yield* fs.makeDirectory(repository, { recursive: true });
    git("-C", repository, "init", "-q");
    git("-C", repository, "config", "user.name", "Tess Test");
    git("-C", repository, "config", "user.email", "tess@example.com");
    NodeFS.writeFileSync(path.join(repository, "tracked"), "tracked");
    git("-C", repository, "add", "tracked");
    git("-C", repository, "commit", "-qm", "init");
    yield* fs.makeDirectory(path.dirname(worktree), { recursive: true });
    git("-C", repository, "worktree", "add", "-q", "--detach", worktree);

    try {
      yield* migrateDefaultHome(home);

      NodeFS.writeSync(descriptor, " after", Buffer.byteLength("before"), "utf8");
      NodeFS.closeSync(descriptor);
      assert.equal(
        NodeFS.readFileSync(path.join(current, "userdata", "statev2.sqlite"), "utf8"),
        "before after",
      );
      assert.equal(NodeFS.readlinkSync(legacy), ".tess");
      assert.doesNotThrow(() => git("-C", worktree, "status", "--short"));
    } finally {
      if (NodeFS.existsSync(openFile)) closeQuietly(descriptor);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("is idempotent after the move", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tess-home-idempotent-" });
    const legacy = path.join(home, ".t3");
    const current = path.join(home, ".tess");
    yield* fs.makeDirectory(path.join(legacy, "userdata"), { recursive: true });

    yield* migrateDefaultHome(home);
    const before = NodeFS.statSync(current).ino;
    yield* migrateDefaultHome(home);

    assert.equal(NodeFS.statSync(current).ino, before);
    assert.equal(NodeFS.readlinkSync(legacy), ".tess");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("preserves both real trees and refuses to choose between them", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tess-home-recovery-" });
    const legacy = path.join(home, ".t3", "userdata");
    const current = path.join(home, ".tess", "userdata");
    yield* fs.makeDirectory(legacy, { recursive: true });
    yield* fs.makeDirectory(current, { recursive: true });
    yield* fs.writeFileString(path.join(legacy, "state"), "legacy");
    yield* fs.writeFileString(path.join(current, "state"), "current");

    yield* migrateDefaultHome(home).pipe(Effect.flip);

    assert.equal(yield* fs.readFileString(path.join(legacy, "state")), "legacy");
    assert.equal(yield* fs.readFileString(path.join(current, "state")), "current");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["directory", "symlink"])("leaves a live state %s in place", (kind) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tess-live-home-" });
    const userdata = path.join(home, ".t3", "userdata");
    if (kind === "symlink") {
      yield* fs.makeDirectory(path.dirname(userdata), { recursive: true });
      yield* fs.makeDirectory(path.join(home, "linked-state"));
      yield* fs.symlink(path.join(home, "linked-state"), userdata);
    }
    yield* holdServerOwnershipLock(path.join(userdata, "server-runtime.json"));
    const failure = yield* migrateDefaultHome(home).pipe(Effect.flip);
    assert.equal(failure._tag, "ServerAlreadyRunningError");
    assert.isFalse(yield* fs.exists(path.join(home, ".tess")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("repairs a missing legacy link without moving a Tess home again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tess-home-half-moved-" });
    yield* fs.makeDirectory(path.join(home, ".tess", "userdata"), { recursive: true });

    const current = path.join(home, ".tess");
    const before = NodeFS.statSync(current).ino;
    yield* migrateDefaultHome(home);
    assert.equal(NodeFS.statSync(current).ino, before);
    assert.equal(NodeFS.readlinkSync(path.join(home, ".t3")), ".tess");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
