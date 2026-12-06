import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

const resolveWindowsUserData = (appDataDirectory: string) =>
  DesktopUserData.resolveUserDataPath({
    appDataDirectory,
    isDevelopment: false,
    platform: "win32",
  }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

const isWindowsHost = HostProcess.Platform.defaultValue() === "win32";

const resolvePosixUserData = (appDataDirectory: string) =>
  DesktopUserData.resolveUserDataPath({
    appDataDirectory,
    isDevelopment: false,
    platform: "darwin",
  }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

it.layer(NodeServices.layer)("DesktopPreReadyFileSystem", (it) => {
  it.effect.skipIf(isWindowsHost)(
    "migrates t3code-v2 to tess-v2 and resolves the same profile on the next launch",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pre-ready-fs-" });
        const previous = path.join(root, "t3code-v2");
        const destination = path.join(root, "tess-v2");
        yield* fileSystem.makeDirectory(path.join(previous, "IndexedDB"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(previous, "Local State"), "v2 state");

        assert.equal(yield* resolvePosixUserData(root), destination);
        assert.equal(yield* fileSystem.readLink(previous), "tess-v2");
        assert.equal(
          yield* fileSystem.readFileString(path.join(destination, "Local State")),
          "v2 state",
        );

        assert.equal(yield* resolvePosixUserData(root), destination);
        assert.equal(yield* fileSystem.readLink(previous), "tess-v2");
        assert.deepEqual((yield* fileSystem.readDirectory(destination)).toSorted(), [
          "IndexedDB",
          "Local State",
        ]);
      }),
  );

  it.effect.skipIf(isWindowsHost)("moves t3code-v2 into an empty pre-existing tess-v2", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pre-ready-fs-" });
      const previous = path.join(root, "t3code-v2");
      const destination = path.join(root, "tess-v2");
      yield* fileSystem.makeDirectory(previous);
      yield* fileSystem.writeFileString(path.join(previous, "Local State"), "v2 state");
      yield* fileSystem.makeDirectory(destination);

      assert.equal(yield* resolvePosixUserData(root), destination);
      assert.equal(yield* fileSystem.readLink(previous), "tess-v2");
      assert.equal(
        yield* fileSystem.readFileString(path.join(destination, "Local State")),
        "v2 state",
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "fails instead of treating an unreadable profile as missing",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pre-ready-fs-" });
        yield* fileSystem.chmod(root, 0o000);
        yield* Effect.addFinalizer(() => fileSystem.chmod(root, 0o700).pipe(Effect.orDie));

        const exit = yield* Effect.exit(resolveWindowsUserData(root));

        assert.isTrue(Exit.isFailure(exit));
      }),
  );
});
