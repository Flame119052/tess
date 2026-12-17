import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";
import { HttpClient } from "effect/http";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(
  destroyAll: Effect.Effect<void> = Effect.void,
  sessionListeners?: Array<(phase: "query" | "end", event: Electron.WindowSessionEndEvent) => void>,
) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    onWindowsSessionEvent: (listener) =>
      Effect.sync(() => {
        sessionListeners?.push(listener);
      }),
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

const messageBoxResult = (response: number): Electron.MessageBoxReturnValue => ({
  response,
  checkboxChecked: false,
});

// Quit-guard harness: stub status/http/dialog/powerMonitor, gated shutdown.
// Dialog call numbers passed to `answerDialog` are 1-based.
const makeQuitGuardHarness = (input: {
  readonly platform?: NodeJS.Platform;
  readonly status: () => unknown;
  readonly answerDialog: (
    callNumber: number,
  ) => Effect.Effect<
    Electron.MessageBoxReturnValue,
    ElectronDialog.ElectronDialogShowMessageBoxError
  >;
}) =>
  Effect.gen(function* () {
    const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
    const dialogCalls: Array<Electron.MessageBoxOptions> = [];
    const moveRequestMethods: Array<string> = [];
    const powerListeners = new Map<string, () => void>();
    const exitCodes: Array<number> = [];
    let quits = 0;
    const shutdownRequested = yield* Deferred.make<void>();
    const allowShutdown = yield* Deferred.make<void>();
    const quitRequested = yield* Deferred.make<void>();

    const quit = Effect.sync(() => {
      quits += 1;
    }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
    const exit = (code: number) =>
      Effect.sync(() => {
        exitCodes.push(code);
      });
    const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
      request: Deferred.succeed(shutdownRequested, undefined).pipe(Effect.asVoid),
      awaitRequest: Deferred.await(shutdownRequested),
      markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
      awaitComplete: Deferred.await(allowShutdown),
      isComplete: Deferred.isDone(allowShutdown),
    });
    const layerDialog = Layer.succeed(ElectronDialog.ElectronDialog, {
      showMessageBox: (options: Electron.MessageBoxOptions) =>
        Effect.flatMap(
          Effect.sync(() => {
            dialogCalls.push(options);
          }),
          () => input.answerDialog(dialogCalls.length),
        ),
    } as unknown as ElectronDialog.ElectronDialog["Service"]);
    const layerPowerMonitor = Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
      onSimpleEvent: (eventName: string, listener: () => void) =>
        Effect.sync(() => {
          powerListeners.set(eventName, listener);
        }),
    } as unknown as ElectronPowerMonitor.ElectronPowerMonitor["Service"]);
    const layerBackendPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
      primary: Effect.succeed({
        currentConfig: Effect.succeedSome({ httpBaseUrl: "http://127.0.0.1:1" }),
      }),
    } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
    const layerAuth = Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
      getBearerToken: Effect.succeed("test-token"),
    } as unknown as DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"]);
    const layerHttp = Layer.succeed(HttpClient.HttpClient, {
      execute: (request: { readonly method: string }) =>
        Effect.sync(() => {
          if (request.method === "POST") moveRequestMethods.push(request.method);
          return {
            status: 200,
            json: Effect.succeed(request.method === "POST" ? {} : input.status()),
          };
        }),
    } as unknown as HttpClient.HttpClient);
    const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform: input.platform ?? "darwin",
      isDevelopment: false,
      appImagePath: Option.none(),
    } as DesktopEnvironment.DesktopEnvironment["Service"]);

    const layer = DesktopLifecycle.layer.pipe(
      Layer.provideMerge(layerElectronApp(appListeners, quit, exit)),
      Layer.provideMerge(layerElectronTheme),
      Layer.provideMerge(layerElectronWindow()),
      Layer.provideMerge(layerDesktopWindow()),
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(layerDesktopShutdown),
      Layer.provideMerge(DesktopState.layer),
      Layer.provideMerge(layerDialog),
      Layer.provideMerge(layerPowerMonitor),
      Layer.provideMerge(layerBackendPool),
      Layer.provideMerge(layerAuth),
      Layer.provideMerge(layerHttp),
    );

    return {
      layer,
      appListeners,
      dialogCalls,
      moveRequestMethods,
      powerListeners,
      exitCodes,
      quitCalls: () => quits,
      shutdownRequested,
      allowShutdown,
      quitRequested,
    };
  });

describe("DesktopLifecycle", () => {
  it.effect("delays Windows session-end queries for the Tess handoff", () =>
    Effect.gen(function* () {
      const sessionListeners: Array<
        (phase: "query" | "end", event: Electron.WindowSessionEndEvent) => void
      > = [];
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "win32",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(new Map())),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(Effect.void, sessionListeners)),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          assert.equal(sessionListeners.length, 1);
          let prevented = false;
          sessionListeners[0]?.("query", {
            defaultPrevented: false,
            preventDefault: () => {
              prevented = true;
            },
            reasons: [],
          } as Electron.WindowSessionEndEvent);
          sessionListeners[0]?.("end", {
            defaultPrevented: false,
            preventDefault: () => undefined,
            reasons: [],
          } as Electron.WindowSessionEndEvent);
          yield* Effect.yieldNow;

          assert.isTrue(prevented);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["darwin", "win32", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(destroyAll)),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          const event = { preventDefault: () => undefined } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const eventsBeforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(eventsBeforeCleanup, ["flush", "destroy", "request"]);
          assert.deepEqual(events, ["flush", "destroy", "request", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3CODE://pair?token=spent",
          "t3code://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "keeps the installer disarmed during the update dialog and guards the real quit exactly once",
    () =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<Electron.MessageBoxReturnValue>();
        const harness = yield* makeQuitGuardHarness({
          status: () => ({ activeHostId: "local", localHostId: "local" }),
          answerDialog: (attempt) =>
            attempt === 1 ? Deferred.await(answer) : Effect.succeed(messageBoxResult(1)),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            const state = yield* DesktopState.DesktopState;
            const install = yield* Ref.get(state.stagedUpdateQuit);
            assert.isNotNull(install);
            const event = { preventDefault: () => undefined } as Electron.Event;
            let armed = 0;
            const prepare = Effect.sync(() => {
              armed += 1;
            });
            const pending = yield* Effect.forkChild(install!(prepare));
            yield* TestClock.adjust("245 seconds");
            assert.equal(armed, 0);
            assert.deepEqual(harness.dialogCalls[0]?.buttons, [
              "Move Tess and update",
              "Restart and install",
              "Cancel",
            ]);
            harness.appListeners.get("before-quit")?.(event);
            assert.isFalse(yield* install!(prepare));
            assert.equal(harness.dialogCalls.length, 1);
            assert.equal(harness.quitCalls(), 0);
            yield* Deferred.succeed(answer, messageBoxResult(2));
            assert.isFalse(yield* Fiber.join(pending));
            assert.equal(armed, 0);
            assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));
            assert.isTrue(yield* Effect.isFailure(install!(Effect.fail("stage replaced"))));
            assert.equal(harness.quitCalls(), 0);
            assert.isTrue(yield* install!(prepare));
            assert.equal(armed, 1);
            assert.equal(harness.quitCalls(), 1);
            harness.appListeners.get("before-quit")?.(event);
            yield* Deferred.await(harness.shutdownRequested);
            assert.equal(harness.dialogCalls.length, 3);
            assert.deepEqual(harness.exitCodes, []);
            yield* Deferred.succeed(harness.allowShutdown, undefined);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "keeps the app alive on cancel, ignores concurrent quits while choosing, and allows a later retry",
    () =>
      Effect.gen(function* () {
        const answerGate = yield* Deferred.make<Electron.MessageBoxReturnValue>();
        const harness = yield* makeQuitGuardHarness({
          status: () => ({ activeHostId: "host-1", localHostId: "host-1" }),
          answerDialog: (callNumber) =>
            callNumber === 1 ? Deferred.await(answerGate) : Effect.succeed(messageBoxResult(1)),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            const state = yield* DesktopState.DesktopState;

            const event = { preventDefault: () => undefined } as Electron.Event;
            harness.appListeners.get("before-quit")?.(event);
            yield* Effect.yieldNow;

            assert.equal(harness.dialogCalls.length, 1);
            assert.deepEqual(harness.dialogCalls[0]?.buttons, [
              "Move Tess and quit",
              "Quit anyway",
              "Cancel",
            ]);
            assert.isFalse(
              (harness.dialogCalls[0]?.detail ?? "").toLowerCase().includes("shut"),
              "an ordinary quit must not use shutdown wording",
            );

            // Concurrent quits while the choice is pending: no second
            // dialog, and the stalled-shutdown exit must not arm yet.
            harness.appListeners.get("before-quit")?.(event);
            yield* TestClock.adjust("20 seconds");
            harness.appListeners.get("before-quit")?.(event);
            yield* Effect.yieldNow;
            assert.equal(harness.dialogCalls.length, 1);
            assert.deepEqual(harness.exitCodes, []);
            assert.equal(harness.quitCalls(), 0);
            assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));

            yield* Deferred.succeed(answerGate, messageBoxResult(2));
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isFalse(yield* Ref.get(state.quitting));
            assert.equal(harness.quitCalls(), 0);
            assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));

            // A later retry runs the guard again and can confirm the quit.
            harness.appListeners.get("before-quit")?.(event);
            yield* Deferred.await(harness.shutdownRequested);
            assert.equal(harness.dialogCalls.length, 2);
            assert.deepEqual(harness.dialogCalls[1]?.buttons, [
              "Move Tess and quit",
              "Quit anyway",
              "Cancel",
            ]);
            yield* Deferred.succeed(harness.allowShutdown, undefined);
            yield* Deferred.await(harness.quitRequested);
            assert.equal(harness.quitCalls(), 1);
            assert.deepEqual(harness.exitCodes, []);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("keeps the app alive when the quit dialog fails, then allows a retry", () =>
    Effect.gen(function* () {
      const harness = yield* makeQuitGuardHarness({
        status: () => ({ activeHostId: "host-1", localHostId: "host-1" }),
        answerDialog: (callNumber) =>
          callNumber === 1
            ? Effect.fail(
                new ElectronDialog.ElectronDialogShowMessageBoxError({
                  type: "warning",
                  titleLength: null,
                  messageLength: 1,
                  detailLength: null,
                  buttonCount: 3,
                  cause: "dialog unavailable",
                }),
              )
            : Effect.succeed(messageBoxResult(1)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          const state = yield* DesktopState.DesktopState;
          const event = { preventDefault: () => undefined } as Electron.Event;

          harness.appListeners.get("before-quit")?.(event);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(harness.dialogCalls.length, 1);
          assert.isFalse(yield* Ref.get(state.quitting));
          assert.equal(harness.quitCalls(), 0);
          assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));

          harness.appListeners.get("before-quit")?.(event);
          yield* Deferred.await(harness.shutdownRequested);
          assert.equal(harness.dialogCalls.length, 2);
          yield* Deferred.succeed(harness.allowShutdown, undefined);
          yield* Deferred.await(harness.quitRequested);
          assert.equal(harness.quitCalls(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each([
    { activeHostId: null, localHostId: "host-1" },
    {},
    { activeHostId: 123, localHostId: 123 },
    { activeHostId: "host-2", localHostId: "host-1" },
  ])("allows quit without a dialog when this host is not the known active owner", (status) =>
    Effect.gen(function* () {
      const harness = yield* makeQuitGuardHarness({
        status: () => status,
        answerDialog: () => Effect.succeed(messageBoxResult(2)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          const event = { preventDefault: () => undefined } as Electron.Event;

          harness.appListeners.get("before-quit")?.(event);
          yield* Deferred.await(harness.shutdownRequested);
          assert.deepEqual(harness.dialogCalls, []);
          assert.deepEqual(harness.moveRequestMethods, []);

          yield* Deferred.succeed(harness.allowShutdown, undefined);
          yield* Deferred.await(harness.quitRequested);
          assert.equal(harness.quitCalls(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "uses shutdown wording only after a powerMonitor shutdown, and consumes that intent",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeQuitGuardHarness({
          status: () => ({ activeHostId: "host-1", localHostId: "host-1" }),
          answerDialog: (callNumber) => Effect.succeed(messageBoxResult(callNumber === 1 ? 2 : 1)),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            const state = yield* DesktopState.DesktopState;

            // Only the shutdown announcement is subscribed: sleep and other
            // power changes never record an intent or trigger a quit.
            assert.deepEqual([...harness.powerListeners.keys()], ["shutdown"]);
            harness.powerListeners.get("shutdown")?.();
            yield* Effect.yieldNow;
            assert.equal(harness.dialogCalls.length, 0);
            assert.equal(harness.quitCalls(), 0);
            assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));

            const event = { preventDefault: () => undefined } as Electron.Event;
            harness.appListeners.get("before-quit")?.(event);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.equal(harness.dialogCalls.length, 1);
            assert.deepEqual(harness.dialogCalls[0]?.buttons, [
              "Move Tess and shut down",
              "Shut down anyway",
              "Cancel",
            ]);
            assert.include(harness.dialogCalls[0]?.detail ?? "", "Shutdown is paused");
            // Cancelled before any move request, and the app stays alive.
            assert.deepEqual(harness.moveRequestMethods, []);
            assert.isFalse(yield* Ref.get(state.quitting));
            assert.equal(harness.quitCalls(), 0);

            // The announcement was consumed by that attempt: a retry is an
            // ordinary quit again, not a stale shutdown.
            harness.appListeners.get("before-quit")?.(event);
            yield* Deferred.await(harness.shutdownRequested);
            assert.equal(harness.dialogCalls.length, 2);
            assert.deepEqual(harness.dialogCalls[1]?.buttons, [
              "Move Tess and quit",
              "Quit anyway",
              "Cancel",
            ]);
            yield* Deferred.succeed(harness.allowShutdown, undefined);
            yield* Deferred.await(harness.quitRequested);
            assert.equal(harness.quitCalls(), 1);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "moves best-effort without a dialog on a Windows shutdown so shutdown is not blocked forever",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeQuitGuardHarness({
          platform: "win32",
          status: () => ({ activeHostId: "host-1", localHostId: "host-1" }),
          answerDialog: () => Effect.succeed(messageBoxResult(2)),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;

            harness.powerListeners.get("shutdown")?.();
            yield* Effect.yieldNow;
            assert.deepEqual(harness.moveRequestMethods, []);

            const event = { preventDefault: () => undefined } as Electron.Event;
            harness.appListeners.get("before-quit")?.(event);
            // Bounded move polling (8 x 500ms), then the quit proceeds even
            // though ownership never moved.
            for (let attempt = 0; attempt < 8; attempt += 1) {
              yield* TestClock.adjust("500 millis");
            }
            yield* Deferred.await(harness.shutdownRequested);
            assert.deepEqual(harness.dialogCalls, []);
            assert.deepEqual(harness.moveRequestMethods, ["POST"]);

            yield* Deferred.succeed(harness.allowShutdown, undefined);
            yield* Deferred.await(harness.quitRequested);
            assert.equal(harness.quitCalls(), 1);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("proceeds after Tess moves to another computer", () =>
    Effect.gen(function* () {
      let statusReads = 0;
      const harness = yield* makeQuitGuardHarness({
        status: () => {
          statusReads += 1;
          // First read: this host owns Tess. Later reads: another host does.
          return statusReads === 1
            ? { activeHostId: "host-1", localHostId: "host-1" }
            : { activeHostId: "host-2", localHostId: "host-1" };
        },
        answerDialog: () => Effect.succeed(messageBoxResult(0)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          const event = { preventDefault: () => undefined } as Electron.Event;

          harness.appListeners.get("before-quit")?.(event);
          yield* Effect.yieldNow;
          assert.equal(harness.dialogCalls.length, 1);
          assert.deepEqual(harness.moveRequestMethods, ["POST"]);

          yield* TestClock.adjust("500 millis");
          yield* Deferred.await(harness.shutdownRequested);
          assert.equal(harness.dialogCalls.length, 1);

          yield* Deferred.succeed(harness.allowShutdown, undefined);
          yield* Deferred.await(harness.quitRequested);
          assert.equal(harness.quitCalls(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the app alive when no linked computer takes over before the move timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makeQuitGuardHarness({
        status: () => ({ activeHostId: "host-1", localHostId: "host-1" }),
        // Call 1: Move. Call 2 (failure dialog): Cancel (index 1).
        // Call 3 (retry first dialog): Quit anyway (also index 1).
        answerDialog: (callNumber) => Effect.succeed(messageBoxResult(callNumber === 1 ? 0 : 1)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          const state = yield* DesktopState.DesktopState;
          const event = { preventDefault: () => undefined } as Electron.Event;

          harness.appListeners.get("before-quit")?.(event);
          yield* Effect.yieldNow;
          assert.deepEqual(harness.moveRequestMethods, ["POST"]);

          // Move polling: 12 x 500ms, then the failure dialog appears.
          for (let attempt = 0; attempt < 12; attempt += 1) {
            yield* TestClock.adjust("500 millis");
          }
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(harness.dialogCalls.length, 2);
          assert.deepEqual(harness.dialogCalls[1]?.buttons, ["Quit anyway", "Cancel"]);
          assert.equal(harness.dialogCalls[1]?.message, "Tess could not move before quitting.");
          assert.equal(
            harness.dialogCalls[1]?.detail,
            "No linked computer took over in time. You can quit Tess anyway.",
          );
          assert.isFalse(yield* Ref.get(state.quitting));
          assert.equal(harness.quitCalls(), 0);
          assert.isFalse(yield* Deferred.isDone(harness.shutdownRequested));

          harness.appListeners.get("before-quit")?.(event);
          yield* Deferred.await(harness.shutdownRequested);
          assert.equal(harness.dialogCalls.length, 3);
          yield* Deferred.succeed(harness.allowShutdown, undefined);
          yield* Deferred.await(harness.quitRequested);
          assert.equal(harness.quitCalls(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );
});
