import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";

const unused = Effect.die("unused");

describe("DesktopCustomFrontend", () => {
  it.effect("does not reload when a watched build file changes without a new index.html", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-custom-frontend-" });
      const dist = path.join(root, "dist");
      yield* realFs.makeDirectory(path.join(dist, "assets"), { recursive: true });
      yield* realFs.writeFileString(path.join(dist, "index.html"), "<script src=/assets/a.js>");
      yield* realFs.writeFileString(path.join(dist, "assets", "chunk.js"), "export {}");

      // Windows reports an NTFS last-access update after a read as a change event.
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const reloads = yield* Ref.make(0);
      const reloaded = yield* Queue.unbounded<void>();
      // The debounce starts its timer as it sees an event; adjusting before then wakes nothing.
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const timers = yield* Queue.unbounded<void>();
      const clock: Clock.Clock = {
        ...testClock,
        sleep: (duration) =>
          Queue.offer(timers, undefined).pipe(Effect.andThen(testClock.sleep(duration))),
      };
      const layer = DesktopCustomFrontend.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, {
              ...realFs,
              watch: (watched, options) =>
                options?.recursive ? Stream.fromQueue(events) : Stream.never,
            }),
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              pickFolder: () => unused,
              pickFiles: () => unused,
              showMessageBox: () => unused,
              showMessageBoxSync: () => unused,
              showErrorBox: () => unused,
            }),
            Layer.succeed(DesktopWindow.DesktopWindow, {
              runMainContentsCommand: () =>
                Ref.update(reloads, (n) => n + 1).pipe(
                  Effect.andThen(Queue.offer(reloaded, undefined)),
                ),
            } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.strictEqual(error, undefined);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* Queue.clear(reloaded);
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "assets", "chunk.js") });
        yield* Queue.take(timers);
        yield* testClock.adjust("1 second");

        // The watcher handles one event at a time, so the next timer means this one is done.
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "index.html") });
        yield* Queue.take(timers);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* realFs.writeFileString(
          path.join(dist, "index.html"),
          "<script src=/assets/rebuilt.js>",
        );
        yield* testClock.adjust("1 second");
        yield* Queue.take(reloaded);
        assert.strictEqual(yield* Ref.get(reloads), 2);
      }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const DEV_SHA = "a".repeat(40);
  const BUILD_SHA = "b".repeat(40);

  const makeCheckout = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-lane-checkout-" });
    const dist = path.join(root, "apps", "web", "dist");
    yield* fileSystem.makeDirectory(dist, { recursive: true });
    yield* fileSystem.writeFileString(path.join(dist, "index.html"), "<html>custom</html>");
    yield* fileSystem.makeDirectory(path.join(root, ".git", "refs", "heads"), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    yield* fileSystem.writeFileString(
      path.join(root, ".git", "refs", "heads", "main"),
      `${DEV_SHA}\n`,
    );
    return { root: yield* fileSystem.realPath(root), dist: yield* fileSystem.realPath(dist) };
  });

  const laneLayer = (
    messages: string[],
    deps: DesktopCustomFrontend.DesktopCustomFrontendDeps,
    initialCustomFrontend: DesktopAppSettings.CustomFrontend | null,
  ) =>
    DesktopCustomFrontend.layerTest(deps).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            customFrontend: initialCustomFrontend,
          }),
          Layer.succeed(ElectronDialog.ElectronDialog, {
            pickFolder: () => unused,
            pickFiles: () => unused,
            showMessageBox: (options) =>
              Effect.sync(() => {
                messages.push(String(options.message));
                return { response: 0, checkboxChecked: false };
              }),
            showMessageBoxSync: () => unused,
            showErrorBox: () => unused,
          }),
          Layer.succeed(DesktopWindow.DesktopWindow, {
            runMainContentsCommand: () => Effect.void,
          } as unknown as DesktopWindow.DesktopWindow["Service"]),
        ),
      ),
      Layer.provide(NodeServices.layer),
    );

  it.effect("stamps the checkout commit on choose and carries it in the badge", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist } = yield* makeCheckout;
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.strictEqual(error, undefined);
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: DEV_SHA,
        });
        const path = yield* Path.Path;
        assert.deepEqual(frontend.current()?.badge, {
          label: path.basename(root),
          title: root,
          commitSha: DEV_SHA,
        });
      }).pipe(Effect.provide(laneLayer(messages, {}, null)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "auto-restores at startup when nightly contains the stamped commit, then pins on re-choose",
    () =>
      Effect.gen(function* () {
        const messages: string[] = [];
        const { root, dist } = yield* makeCheckout;
        const layer = laneLayer(
          messages,
          {
            buildCommitSha: Effect.succeedSome(BUILD_SHA),
            containsCommit: () => Effect.succeed("contains"),
          },
          { directory: dist, checkout: root, commitSha: DEV_SHA },
        );
        yield* Effect.gen(function* () {
          const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* frontend.start;
          assert.isUndefined(frontend.current());
          assert.isNull((yield* settings.get).customFrontend);
          assert.deepEqual(messages, [
            `Your dev change is in nightly ${BUILD_SHA.slice(0, 7)}; back on nightly`,
          ]);

          // Reverse path: choosing the same frontend again in this session brings it back
          // and pins the commit so the next launch keeps it without the notice.
          const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
          assert.strictEqual(error, undefined);
          assert.isDefined(frontend.current());
          assert.deepEqual((yield* settings.get).customFrontend, {
            directory: dist,
            checkout: root,
            commitSha: DEV_SHA,
            pinned: true,
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the custom frontend at startup when containment is unknown", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist } = yield* makeCheckout;
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(BUILD_SHA),
          containsCommit: () => Effect.succeed("unknown"),
        },
        { directory: dist, checkout: root, commitSha: DEV_SHA },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        assert.isDefined(frontend.current());
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: DEV_SHA,
        });
        assert.deepEqual(messages, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-restores without asking the network when the stamp is the build commit", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist } = yield* makeCheckout;
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(DEV_SHA),
          containsCommit: () => Effect.die("containment must not be fetched for equal commits"),
        },
        { directory: dist, checkout: root, commitSha: DEV_SHA },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        assert.isUndefined(frontend.current());
        assert.isNull((yield* settings.get).customFrontend);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
