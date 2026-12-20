// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive real git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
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

  const BUILD_SHA = "b".repeat(40);

  // A real checkout: the background auto-restore proof runs git status, so a hand-written
  // .git folder cannot stand in for clean/dirty. dist/ is ignored and written after the
  // commit, which is exactly a build produced from HEAD.
  const makeCheckout = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-lane-checkout-" });
    const git = (args: string[]) =>
      NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(root, ".gitignore"), "dist/\n");
    yield* fileSystem.writeFileString(path.join(root, "README.md"), "hi\n");
    git(["add", ".gitignore", "README.md"]);
    git(["commit", "-q", "-m", "initial"]);
    const dist = path.join(root, "apps", "web", "dist");
    yield* fileSystem.makeDirectory(dist, { recursive: true });
    yield* fileSystem.writeFileString(path.join(dist, "index.html"), "<html>custom</html>");
    return {
      root: yield* fileSystem.realPath(root),
      dist: yield* fileSystem.realPath(dist),
      sha: git(["rev-parse", "HEAD"]).trim(),
    };
  });

  const laneLayer = (
    messages: string[],
    deps: DesktopCustomFrontend.DesktopCustomFrontendDeps,
    initialCustomFrontend: DesktopAppSettings.CustomFrontend | null,
  ) =>
    DesktopCustomFrontend.layerTest({
      ...deps,
      showNotice: (message) =>
        Effect.sync(() => {
          messages.push(message);
        }),
    }).pipe(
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
      const { root, dist, sha } = yield* makeCheckout;
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.strictEqual(error, undefined);
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: sha,
        });
        const path = yield* Path.Path;
        assert.deepEqual(frontend.current()?.badge, {
          label: path.basename(root),
          title: root,
          commitSha: sha,
        });
      }).pipe(Effect.provide(laneLayer(messages, {}, null)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "auto-restores at startup when nightly contains the stamped commit, then pins on re-choose",
    () =>
      Effect.gen(function* () {
        const messages: string[] = [];
        const { root, dist, sha } = yield* makeCheckout;
        const layer = laneLayer(
          messages,
          {
            buildCommitSha: Effect.succeedSome(BUILD_SHA),
            containsCommit: () => Effect.succeed("contains"),
          },
          { directory: dist, checkout: root, commitSha: sha },
        );
        yield* Effect.gen(function* () {
          const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const cleared = yield* Deferred.make<void>();
          yield* frontend.onChange(() => Deferred.doneUnsafe(cleared, Effect.void));
          yield* frontend.start;
          // The check runs in the background after startup; onChange fires when it clears.
          yield* Deferred.await(cleared);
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
            commitSha: sha,
            pinned: true,
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the custom frontend at startup when containment is unknown", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const checked = yield* Deferred.make<void>();
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(BUILD_SHA),
          containsCommit: () =>
            Deferred.succeed(checked, undefined).pipe(Effect.as("unknown" as const)),
        },
        { directory: dist, checkout: root, commitSha: sha },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        yield* Deferred.await(checked);
        assert.isDefined(frontend.current());
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: sha,
        });
        assert.deepEqual(messages, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-restores without asking the network when the stamp is the build commit", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(sha),
          containsCommit: () => Effect.die("containment must not be fetched for equal commits"),
        },
        { directory: dist, checkout: root, commitSha: sha },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const cleared = yield* Deferred.make<void>();
        yield* frontend.onChange(() => Deferred.doneUnsafe(cleared, Effect.void));
        yield* frontend.start;
        yield* Deferred.await(cleared);
        assert.isUndefined(frontend.current());
        assert.isNull((yield* settings.get).customFrontend);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a dirty checkout at a contained commit", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Uncommitted edit: what is served no longer matches the contained HEAD commit.
      yield* fileSystem.writeFileString(path.join(root, "README.md"), "dirty\n");
      const proven = yield* Deferred.make<void>();
      const logger = Logger.make(({ message }) => {
        if (String(message).includes("not proven to match")) {
          Deferred.doneUnsafe(proven, Effect.void);
        }
      });
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(BUILD_SHA),
          containsCommit: () => Effect.succeed("contains"),
        },
        { directory: dist, checkout: root, commitSha: sha },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        // The background proof (git status) decides after containment answers; its
        // keep-path log line is the completion signal.
        yield* Deferred.await(proven);
        assert.isDefined(frontend.current());
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: sha,
        });
        assert.deepEqual(messages, []);
      }).pipe(
        Effect.provide(Layer.mergeAll(layer, Logger.layer([logger], { mergeWithExisting: false }))),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("startup does not await the containment check", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(BUILD_SHA),
          containsCommit: () => Effect.never,
        },
        { directory: dist, checkout: root, commitSha: sha },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        // A never-answering network must not hold startup open: the custom frontend is
        // already serving while the check is still pending in the background.
        yield* frontend.start.pipe(Effect.timeout("2 seconds"));
        assert.isDefined(frontend.current());
        assert.deepEqual(messages, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a fresh stamp replaces the saved commit instead of keeping a stale one", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const seen: string[] = [];
      const asked = yield* Deferred.make<void>();
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(BUILD_SHA),
          containsCommit: (dev) =>
            Effect.sync(() => seen.push(dev)).pipe(
              Effect.andThen(Deferred.succeed(asked, undefined)),
              Effect.as("unknown" as const),
            ),
        },
        { directory: dist, checkout: root, commitSha: "d".repeat(40) },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        assert.deepEqual((yield* settings.get).customFrontend, {
          directory: dist,
          checkout: root,
          commitSha: sha,
        });
        assert.deepEqual(frontend.current()?.badge?.commitSha, sha);
      }).pipe(Effect.provide(layer));
      yield* Deferred.await(asked);
      assert.deepEqual(seen, [sha]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a checkout whose HEAD is unreadable loses its saved commit stamp", () =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const { root, dist, sha } = yield* makeCheckout;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // HEAD now dangles: the fresh stamp has no SHA and must clear the saved one.
      yield* fileSystem.remove(path.join(root, ".git", "refs", "heads", "main"));
      let containmentAsked = false;
      const layer = laneLayer(
        messages,
        {
          buildCommitSha: Effect.succeedSome(sha),
          containsCommit: () =>
            Effect.sync(() => {
              containmentAsked = true;
              return "contains" as const;
            }),
        },
        { directory: dist, checkout: root, commitSha: sha },
      );
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        assert.isDefined(frontend.current());
        assert.isUndefined((yield* settings.get).customFrontend?.commitSha);
        assert.isUndefined(frontend.current()?.badge?.commitSha);
      }).pipe(Effect.provide(layer));
      assert.isFalse(containmentAsked);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
