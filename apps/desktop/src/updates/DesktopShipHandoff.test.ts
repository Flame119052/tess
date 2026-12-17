import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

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
    DesktopShipHandoff.DesktopShipHandoff | FileSystem.FileSystem | Path.Path | Scope.Scope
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
  it.live("ignores a partial stage and offers the complete manifest on publication", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const watching = yield* Deferred.make<void>();
        const readUpdates = yield* handoff.stagedUpdates.pipe(
          Stream.tap((stage) =>
            Option.isNone(stage) ? Deferred.succeed(watching, undefined) : Effect.void,
          ),
          Stream.filter(Option.isSome),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(watching);

        yield* writeShipState(home, {
          ".tess-ship/staged.new/info": "commit=fixture\nversion=1.2.4\n",
        });
        assert.isTrue(Option.isNone(yield* handoff.stagedUpdate));
        yield* writeShipState(home, {
          ".tess-ship/staged.new/info":
            "commit=fixture\nversion=1.2.4\nbuild=1.2.4\nnote=Newest change\nbuild=1.2.3\nnote=Previous change\n",
        });
        yield* fileSystem.rename(
          path.join(home, ".tess-ship", "staged.new"),
          path.join(home, ".tess-ship", "staged"),
        );

        assert.deepEqual(
          Option.flatten(yield* Fiber.join(readUpdates)),
          Option.some({
            version: "1.2.4",
            releaseNotes: [
              { version: "1.2.4", subjects: ["Newest change"] },
              { version: "1.2.3", subjects: ["Previous change"] },
            ],
          }),
        );
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("omits a stage after two failed launches", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, {
          ".t3-ship/staged/info": "commit=fixture\nversion=1.2.4\n",
          ".t3-ship/failed-attempts": refusedRecord("1.2.4", 2),
        });

        assert.isTrue(handoff.available);
        assert.isTrue(Option.isNone(yield* handoff.stagedUpdate));
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("accepts a verified older manifest with no notes after one failed launch", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        yield* writeShipState(home, {
          ".tess-ship/failed-attempts": refusedRecord("1.2.4", 1),
          ".tess-ship/staged/info": "commit=fixture\nversion=1.2.4\n",
        });

        yield* handoff.stage("1.2.4");
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("reads the staged update from the pointer-file stage root", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
        const stageRoot = `${home}/custom-stage`;
        yield* writeShipState(home, {
          ".tess-ship/stage-root": `${stageRoot}\n`,
          "custom-stage/staged/info": "commit=fixture\nversion=1.2.4\n",
        });

        assert.deepEqual(
          yield* handoff.stagedUpdate,
          Option.some({ version: "1.2.4", releaseNotes: [] }),
        );
        assert.isFalse(yield* toolRan(home));
      }),
    ),
  );

  it.effect("passes the selected version to the explicit install command", () =>
    withTempHome(
      (home) =>
        Effect.gen(function* () {
          const handoff = yield* DesktopShipHandoff.DesktopShipHandoff;
          yield* handoff.install("1.2.4");
          assert.equal(
            (yield* spawnedText(home)).trim(),
            "tess-ship install --from-app 1.2.4 confirmed=1.2.4",
          );
        }),
      {
        tessToolScript: (home) =>
          `#!/bin/zsh\nprint -r -- tess-ship "$@" "confirmed=$TESS_SHIP_CONFIRMED_QUIT" >> ${home}/spawned\n`,
      },
    ),
  );
});
