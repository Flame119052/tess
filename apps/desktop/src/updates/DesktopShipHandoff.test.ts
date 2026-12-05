import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShipHandoff from "./DesktopShipHandoff.ts";

// The handoff is the fork's contract with scripts/fork/tess-ship, whose state files these tests
// write by hand: `staged/info` and `failed-attempts` as key=value lines.

const layerService = (home: string) =>
  DesktopShipHandoff.layer.pipe(
    Layer.provide(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src/updates",
        homeDirectory: home,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/repo/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({ T3CODE_HOME: home, T3CODE_MODE: "desktop" }),
          ),
        ),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

// A home with an executable legacy t3-ship that records being run, so a test can prove the
// handoff failed fast instead of handing the version to the tool.
const withTempHome = <A, E>(
  run: (
    home: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopShipHandoff.DesktopShipHandoff | FileSystem.FileSystem | Path.Path
  >,
  options: { readonly tessToolScript?: (home: string) => string } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "tess-ship-handoff-test-" });
    const tool = path.join(home, ".local", "bin", "t3-ship");
    yield* fileSystem.makeDirectory(path.dirname(tool), { recursive: true });
    yield* fileSystem.writeFileString(tool, `#!/bin/zsh\nprint -r -- "$1" >> ${home}/spawned\n`);
    yield* fileSystem.chmod(tool, 0o755);
    if (options.tessToolScript !== undefined) {
      const preferredTool = path.join(home, ".local", "bin", "tess-ship");
      yield* fileSystem.writeFileString(preferredTool, options.tessToolScript(home));
      yield* fileSystem.chmod(preferredTool, 0o755);
    }
    return yield* run(home).pipe(Effect.provide(layerService(home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const writeShipState = (home: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [name, contents] of Object.entries(files)) {
      const target = path.join(home, name);
      yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
      yield* fileSystem.writeFileString(target, contents);
    }
  });

const toolRan = (home: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem
      .exists(path.join(home, "spawned"))
      .pipe(Effect.orElseSucceed(() => false));
  });

const spawnedText = (home: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(path.join(home, "spawned"));
  });

const refusedRecord = (version: string, attempts: number) =>
  `version=${version}\nattempts=${attempts}\nlast=2026-11-29 22:21:29\n`;

describe("DesktopShipHandoff", () => {
  it.effect("refuses to stage a version tess-ship stopped retrying", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, { ".t3-ship/failed-attempts": refusedRecord("1.2.4", 2) });

        assert.isTrue(handoff.available);
        const failure = yield* handoff.stage("1.2.4").pipe(Effect.flip);

        assert.equal(failure._tag, "DesktopShipHandoffError");
        assert.equal(failure.step, "download");
        assert.include(
          failure.message,
          "the last 2 installs of 1.2.4 did not pass their launch check",
        );
        assert.include(failure.message, "tess-ship resume");
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("still stages a version after a single failed launch check", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, {
          ".tess-ship/failed-attempts": refusedRecord("1.2.4", 1),
          ".tess-ship/staged/info": "commit=fixture\nversion=1.2.4\nbuilt=2026-11-29 22:00\n",
        });

        yield* handoff.stage("1.2.4");

        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("ignores an unreadable failed-attempts record", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, {
          ".t3-ship/failed-attempts": "nonsense",
          ".t3-ship/staged/info": "commit=fixture\nversion=1.2.4\n",
        });

        yield* handoff.stage("1.2.4");

        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("refuses to install a staged version tess-ship stopped retrying", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, {
          ".t3-ship/staged/info": "commit=fixture\nversion=1.2.4\n",
          ".t3-ship/failed-attempts": refusedRecord("1.2.4", 2),
        });

        const failure = yield* handoff.ensureInstallWaiter.pipe(Effect.flip);

        assert.equal(failure._tag, "DesktopShipHandoffError");
        assert.equal(failure.step, "install");
        assert.include(failure.message, "did not pass their launch check");
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("prefers tess-ship over the legacy installed path", () =>
    withTempHome(
      (home) =>
        Effect.gen(function* () {
          const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;

          const failure = yield* handoff.ensureInstallWaiter.pipe(Effect.flip);

          assert.equal(failure.step, "install");
          assert.equal((yield* spawnedText(home)).trim(), "tess-ship");
        }),
      {
        tessToolScript: (home) => `#!/bin/zsh
print -r -- tess-ship >> ${home}/spawned
`,
      },
    ),
  );
});
