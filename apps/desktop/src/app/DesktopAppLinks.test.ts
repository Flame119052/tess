import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppLinks from "./DesktopAppLinks.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";

const { requestSingleInstanceLockMock } = vi.hoisted(() => ({
  requestSingleInstanceLockMock: vi.fn(() => true),
}));

const pairLink = "t3code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const layerDesktopAppLinks = (
  isDevelopment = true,
  events: string[] = [],
  platform: NodeJS.Platform = "darwin",
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop({
    exists: () => Effect.succeed(false),
  }),
  shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    showItemInFolder: () => Effect.void,
    copyText: () => Effect.void,
  },
  listeners = new Map<string, (...args: unknown[]) => void>(),
) => {
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir: "/tmp/state",
    isDevelopment,
    appDataDirectory: "/tmp/app-data",
    platform,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: Effect.sync(() => {
      events.push("requestSingleInstanceLock");
      return requestSingleInstanceLockMock();
    }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push(`on:${name}`);
          listeners.set(name, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(name);
          }),
      ).pipe(Effect.asVoid),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopAppLinks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodePathLayer.layerPosix,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        fileSystemLayer,
      ),
    ),
  );
};

const recordingWebLinks = (received: string[]) =>
  DesktopWebLinks.DesktopWebLinks.of({
    receive: (url) => Effect.sync(() => void received.push(url)),
    setRendererReady: () => Effect.void,
  });

beforeEach(() => {
  requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
});

describe("DesktopAppLinks", () => {
  it("sets userData before any profile read and owns the single-instance lock before startup yields", () => {
    const events: string[] = [];
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
    Effect.runSync(
      Effect.scoped(
        Layer.build(layerDesktopAppLinks(false, events, "darwin", DesktopPreReadyFileSystem.layer)),
      ),
    );

    assert.deepEqual(events, [
      "setPath:userData:/tmp/app-data/tess-v2",
      "requestSingleInstanceLock",
      "on:second-instance",
      "on:open-url",
    ]);
  });

  it.effect.each(["darwin", "linux", "win32"] as const)(
    "quits a second launch before the application runtime starts on %s",
    (platform) =>
      Effect.gen(function* () {
        requestSingleInstanceLockMock.mockReturnValueOnce(false);
        const events: string[] = [];
        const runtime = layerDesktopAppLinks(false, events, platform).pipe(
          Layer.flatMap(() =>
            Layer.effectDiscard(
              Effect.sync(() => {
                events.push("initializeApplicationRuntime");
              }),
            ),
          ),
        );
        const exit = yield* Effect.exit(Effect.scoped(Layer.build(runtime)));

        assert.isTrue(Exit.hasInterrupts(exit));
        assert.deepEqual(events, [
          "setPath:userData:/tmp/app-data/tess-v2",
          "requestSingleInstanceLock",
          "quit",
        ]);
      }),
  );

  it.effect.each([
    { name: "macOS open-url", platform: "darwin" as const, channel: "open-url" as const },
    {
      name: "Linux second-instance argv",
      platform: "linux" as const,
      channel: "second-instance" as const,
    },
    {
      name: "Windows second-instance argv",
      platform: "win32" as const,
      channel: "second-instance" as const,
    },
    { name: "launch argv", platform: "darwin" as const, channel: "startup" as const },
  ])("delivers a pairing link from $name", ({ platform, channel }) => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const appLinks = yield* DesktopAppLinks.DesktopAppLinks;
      yield* appLinks.configure;

      if (channel === "open-url") {
        const event = { preventDefault: vi.fn() };
        listeners.get("open-url")!(event, pairLink);
        assert.strictEqual(event.preventDefault.mock.calls.length, 1);
      } else if (channel === "second-instance") {
        listeners.get("second-instance")!({}, ["/opt/t3/T3 Code", "--flag", pairLink]);
      }
      yield* Effect.yieldNow;

      assert.deepEqual(received, [pairLink]);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopAppLinks(true, [], platform, undefined, undefined, listeners)),
      Effect.provideService(
        HostProcess.Arguments,
        channel === "startup" ? ["t3", pairLink] : ["t3"],
      ),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, recordingWebLinks(received)),
    );
  });

  it.effect("ignores links that are neither app links nor web links", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const appLinks = yield* DesktopAppLinks.DesktopAppLinks;
      yield* appLinks.configure;
      const event = { preventDefault: vi.fn() };
      listeners.get("open-url")!(event, "mailto:hello@example.com");
      listeners.get("open-url")!(event, "t3code://pair");
      yield* Effect.yieldNow;

      assert.strictEqual(event.preventDefault.mock.calls.length, 0);
      assert.deepEqual(received, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopAppLinks(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(HostProcess.Arguments, ["t3"]),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, recordingWebLinks(received)),
    );
  });

  it.effect.each(["before configure", "after configure"] as const)(
    "reveals the running window when a second instance launches %s",
    (entry) => {
      const quit = vi.fn();
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const revealed = Promise.withResolvers<unknown>();
      const window = { id: 1 };
      const electronApp = {
        quit: Effect.sync(quit),
        on: (eventName: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(eventName, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const electronWindow = {
        currentMainOrFirst: Effect.succeedSome(window),
        reveal: (value: unknown) => Effect.sync(() => revealed.resolve(value)),
      } as unknown as ElectronWindow.ElectronWindow["Service"];

      return Effect.gen(function* () {
        const appLinks = yield* DesktopAppLinks.DesktopAppLinks;
        if (entry === "before configure") listeners.get("second-instance")?.({}, ["t3"]);
        yield* appLinks.configure;

        assert.equal(quit.mock.calls.length, 0);
        if (entry === "after configure") listeners.get("second-instance")!({}, ["t3"]);
        assert.strictEqual(yield* Effect.promise(() => revealed.promise), window);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerDesktopAppLinks(true, [], "darwin", undefined, undefined, listeners)),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
      );
    },
  );

  it.effect("delivers each queued startup link once, before later links", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const first = "t3code://new?prompt=first";
    const second = "t3code://threads/env-1/thread-1";
    const later = "t3code://new?prompt=later";
    const delivered = Promise.withResolvers<void>();
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const appLinks = yield* DesktopAppLinks.DesktopAppLinks;
      listeners.get("second-instance")?.({}, ["t3", first]);
      listeners.get("second-instance")?.({}, ["t3", second]);
      listeners.get("open-url")?.({ preventDefault: () => undefined }, pairLink);
      assert.deepEqual(received, []);

      yield* appLinks.configure;
      listeners.get("second-instance")!({}, ["t3", later]);
      yield* Effect.promise(() => delivered.promise);

      assert.deepEqual(received, [pairLink, first, second, later]);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopAppLinks(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) =>
            Effect.sync(() => {
              received.push(url);
              if (url === later) delivered.resolve();
            }),
          setRendererReady: () => Effect.void,
        }),
      ),
    );
  });
});
