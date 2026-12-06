// @effect-diagnostics effectFnOpportunity:off -- shutdown orchestration intentionally uses small closures over one backend/auth/dialog triple.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";

export class DesktopLifecycleRelaunchError extends Schema.TaggedError<DesktopLifecycleRelaunchError>()(
  "DesktopLifecycleRelaunchError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop relaunch failed for reason "${this.reason}".`;
  }
}

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronTheme.ElectronTheme;

type DesktopLifecycleRegistrationServices =
  | DesktopLifecycleRuntimeServices
  | ElectronWindow.ElectronWindow;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly relaunch: (
      reason: string,
    ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
    readonly register: Effect.Effect<
      void,
      never,
      Scope.Scope | DesktopLifecycleRegistrationServices
    >;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  makeComponentLogger("desktop-lifecycle");

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
  options: { readonly prepend?: boolean } = {},
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    prependListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (options.prepend) eventTarget.prependListener(eventName, untypedListener);
      else eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (
    afterBoundsFlush: Effect.Effect<void> = Effect.void,
  ): Effect.fn.Return<void, never, DesktopShutdown.DesktopShutdown | DesktopWindow.DesktopWindow> {
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.flushMainWindowBounds;
    yield* afterBoundsFlush;
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
  },
);

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
}

// Longer than a backend's stop budget (SIGTERM, 5s grace, SIGKILL, 1s wait),
// so a double Cmd-Q at the start of a normal quit cannot cut the backend stop
// short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

const startWaitingForShutdown = Effect.fn("desktop.lifecycle.startWaitingForShutdown")(function* (
  quit: QuitState,
) {
  quit.phase = "waiting";
  quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
});

// While a quit waits on shutdown, `quitting` makes activation open nothing. If
// that shutdown stalls, a repeated Quit or SIGTERM is the user's only way out
// short of SIGKILL.
const exitIfShutdownStalled = Effect.fn("desktop.lifecycle.exitIfShutdownStalled")(function* (
  quit: QuitState,
  source: string,
) {
  const pendingMs = Number(
    ((yield* Clock.monotonicTimeNanos) - quit.waitingSinceNanos) / 1_000_000n,
  );
  if (pendingMs < Duration.toMillis(SHUTDOWN_STALL_THRESHOLD)) {
    yield* logLifecycleInfo("quit already in progress", { source, pendingMs });
    return;
  }
  yield* logLifecycleError("desktop shutdown stalled; exiting without it", { source, pendingMs });
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.exit(0);
});

interface TessShutdownStatus {
  readonly activeHostId?: string | null;
  readonly localHostId?: string;
  readonly policy?: { readonly shutdownGuardEnabled?: boolean };
}

/**
 * The Tess shutdown machinery the interactive guard and the Windows session-end path share:
 * a status reader plus a move request, or null when the guard does not apply on this machine.
 */
const tessShutdownPreparation = Effect.fn("desktop.lifecycle.tessShutdownPreparation")(
  function* () {
    const backendPoolOption = yield* Effect.serviceOption(DesktopBackendPool.DesktopBackendPool);
    const authOption = yield* Effect.serviceOption(
      DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth,
    );
    const httpOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (
      backendPoolOption._tag === "None" ||
      authOption._tag === "None" ||
      httpOption._tag === "None"
    ) {
      return null;
    }
    const primary = yield* backendPoolOption.value.primary;
    const configOption = yield* primary.currentConfig;
    if (configOption._tag === "None") return null;
    const token = yield* authOption.value.getBearerToken.pipe(Effect.orElseSucceed(() => null));
    if (token === null) return null;
    const http = httpOption.value;
    const baseUrl = configOption.value.httpBaseUrl;
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request).pipe(Effect.orElseSucceed(() => null));
    const readStatus = Effect.fn("desktop.lifecycle.readTessShutdownStatus")(function* () {
      const response = yield* execute(
        HttpClientRequest.bearerToken(
          HttpClientRequest.get(new URL("/api/tess/entity/status", baseUrl).href),
          token,
        ),
      );
      if (response === null || response.status !== 200) return null;
      return (yield* response.json.pipe(
        Effect.orElseSucceed((): unknown => null),
      )) as TessShutdownStatus | null;
    });
    const requestMove = HttpClientRequest.bodyJsonUnsafe(
      HttpClientRequest.bearerToken(
        HttpClientRequest.post(new URL("/api/tess/entity/move", baseUrl).href),
        token,
      ),
      { reason: "The active computer is shutting down." },
    );
    return { execute, readStatus, requestMove } as const;
  },
);

const tessShutdownChoice = Effect.fn("desktop.lifecycle.tessShutdownChoice")(function* () {
  const dialogOption = yield* Effect.serviceOption(ElectronDialog.ElectronDialog);
  if (dialogOption._tag === "None") return "allow" as const;
  const preparation = yield* tessShutdownPreparation();
  if (preparation === null) return "allow" as const;
  const { execute, readStatus, requestMove } = preparation;

  const status = yield* readStatus();
  if (
    status === null ||
    status.policy?.shutdownGuardEnabled === false ||
    status.activeHostId === null ||
    status.activeHostId !== status.localHostId
  ) {
    return "allow" as const;
  }

  const choice = yield* dialogOption.value
    .showMessageBox({
      type: "warning",
      title: "Tess is active on this computer",
      message: "Tess is active on this computer.",
      detail:
        "Shutdown is paused so Tess can save her partial work and move to another paired computer. macOS can delay application termination, but it cannot guarantee the machine will wait forever.",
      buttons: ["Move Tess and shut down", "Shut down anyway", "Cancel"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: 2 }) as Electron.MessageBoxReturnValue));
  if (choice.response === 2) return "cancel" as const;
  if (choice.response === 1) return "allow" as const;

  yield* execute(requestMove);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    yield* Effect.sleep(500);
    const moved = yield* readStatus();
    if (moved !== null && moved.activeHostId !== moved.localHostId) return "allow" as const;
  }
  const failed = yield* dialogOption.value
    .showMessageBox({
      type: "warning",
      title: "Tess could not move",
      message: "Tess could not move before shutdown.",
      detail: "No paired voter accepted ownership in time. You can override and shut down anyway.",
      buttons: ["Shut down anyway", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: 1 }) as Electron.MessageBoxReturnValue));
  return failed.response === 0 ? ("allow" as const) : ("cancel" as const);
});

/**
 * `query-session-end` can delay Windows while Tess moves; `session-end` is uncancellable.
 * Electron 44 has no custom shutdown-block-reason binding, so the handoff stays best-effort.
 */
const tessSessionEndMove = Effect.fn("desktop.lifecycle.tessSessionEndMove")(function* () {
  const preparation = yield* tessShutdownPreparation();
  if (preparation === null) return;
  const { execute, readStatus, requestMove } = preparation;
  const status = yield* readStatus();
  if (
    status === null ||
    status.policy?.shutdownGuardEnabled === false ||
    status.activeHostId === null ||
    status.activeHostId !== status.localHostId
  ) {
    return;
  }
  yield* execute(requestMove);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    yield* Effect.sleep(500);
    const moved = yield* readStatus();
    if (moved !== null && moved.activeHostId !== moved.localHostId) return;
  }
  yield* logLifecycleInfo("session end: Tess handoff did not finish before Windows moved on");
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, "before-quit"));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* startWaitingForShutdown(quit);
      yield* Ref.set(state.quitting, true);
      yield* logLifecycleInfo("before-quit received");
      const tessChoice = yield* tessShutdownChoice();
      if (tessChoice === "cancel") {
        quit.phase = "running";
        yield* Ref.set(state.quitting, false);
        return;
      }
      yield* requestDesktopShutdownAndWait(
        electronWindow.destroyAll.pipe(
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before shutdown", { cause }),
          ),
        ),
      );
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).finally(() => {
    quit.phase = "allowed";
    void runEffect(
      Effect.gen(function* () {
        const electronApp = yield* ElectronApp.ElectronApp;
        yield* electronApp.quit;
      }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
    );
  });
}

function quitFromSignal(
  signal: "SIGINT" | "SIGTERM",
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, signal));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* startWaitingForShutdown(quit);
      yield* logLifecycleInfo("process signal received", { signal });
      yield* requestDesktopShutdownAndWait();
      quit.phase = "allowed";
      yield* electronApp.quit;
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

/** @public */
export const make = DesktopLifecycle.of({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      yield* Ref.set(state.quitting, true);
      yield* requestDesktopShutdownAndWait();
      if (environment.isDevelopment) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: yield* HostProcess.ExecutablePath,
        args: args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        return logLifecycleError(error.message, { error });
      }),
      Effect.forkDetach,
      Effect.asVoid,
    );
  }),
  register: Effect.gen(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    const quit: QuitState = { phase: "running", waitingSinceNanos: 0n };
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      quit.phase = "allowed";
      // This event is synchronous and the updater's quit proceeds as soon as
      // the listener returns, so a forked destroyAll would race the quit
      // and windows could still be open when the process exits (visible on
      // macOS). Destroy them inline.
      Effect.runSyncWith(context)(
        electronWindow.destroyAll.pipe(
          Effect.andThen(logLifecycleInfo("allowing updater-controlled quit")),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      handleBeforeQuit(event, runEffect, quit);
    });
    yield* electronApp.on("activate", () => {
      void runEffect(
        Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          if (yield* Ref.get(state.quitting)) return;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      void runEffect(
        Effect.gen(function* () {
          const app = yield* ElectronApp.ElectronApp;
          const state = yield* DesktopState.DesktopState;
          if (environment.platform !== "darwin" && !(yield* Ref.get(state.quitting))) {
            yield* app.quit;
          }
        }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
      );
    });

    // Electron can exit without before-quit, e.g. when the X11/Wayland connection drops.
    // Children (the backend too) get SIGTERM while main still holds an AppImage mount open.
    // Prepended so the record is buffered before the trace sink's own exit flush runs.
    yield* addScopedListener(
      process,
      "exit",
      (exitCode: number) => {
        Effect.runSyncWith(context)(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            // "allowed" without a finished shutdown is the updater's quit; its relaunched app is a child.
            if (quit.phase === "allowed" || (yield* shutdown.isComplete)) return;
            const attributes = { exitCode, quitPhase: quit.phase };
            yield* Effect.gen(function* () {
              yield* logLifecycleError(
                "desktop main process exiting before shutdown completed",
                attributes,
              );
              if (environment.platform !== "linux") return;
              const killed = stopChildProcessesBeforeExit(process.pid);
              yield* Effect.annotateCurrentSpan({ killedChildPids: killed });
            }).pipe(Effect.withSpan("desktop.lifecycle.exit", { attributes }));
          }),
        );
      },
      { prepend: true },
    );

    if (environment.platform === "win32") {
      // Logoff/shutdown never reaches SIGINT or the app-level quit events. These are window events.
      let sessionHandoffRunning = false;
      yield* electronWindow.onWindowsSessionEvent((phase, event) => {
        if (phase === "query") {
          event.preventDefault();
          void runEffect(
            logLifecycleInfo("Windows session end queried; delaying for Tess handoff").pipe(
              Effect.withSpan("desktop.lifecycle.querySessionEnd"),
            ),
          );
        }
        if (sessionHandoffRunning) return;
        sessionHandoffRunning = true;
        void runEffect(
          tessSessionEndMove().pipe(
            Effect.withSpan("desktop.lifecycle.sessionEnd"),
            Effect.orElseSucceed(() => undefined),
          ),
        ).finally(() => {
          sessionHandoffRunning = false;
        });
      });
    } else {
      yield* addScopedListener(process, "SIGINT", () => {
        quitFromSignal("SIGINT", runEffect, quit);
      });
      yield* addScopedListener(process, "SIGTERM", () => {
        quitFromSignal("SIGTERM", runEffect, quit);
      });
    }

    // Unscoped: the app scope closes before Electron exits, and every exit path must run this.
    if (environment.platform === "linux" && Option.isSome(environment.appImagePath)) {
      yield* Effect.sync(() => {
        process.once("exit", () => stopZygotesBeforeExit(process.pid));
      });
    }
  }).pipe(Effect.withSpan("desktop.lifecycle.register")),
});

export const layer = Layer.succeed(DesktopLifecycle, make);
