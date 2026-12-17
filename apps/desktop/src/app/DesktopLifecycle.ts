import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";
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
import * as DesktopQuitIntent from "./DesktopQuitIntent.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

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
      channelSwitch?: {
        readonly execPath: string;
        /** Shown before exiting when the switch cannot finish; the user reopens the target. */
        readonly reportFailure: Effect.Effect<void>;
      },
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
  // "choosing": user choice pending (no dialog/shutdown/exit yet). "waiting":
  // confirmed quit in progress, so stalled-shutdown recovery applies.
  phase: "running" | "choosing" | "staged" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
  activeIntentKind: DesktopQuitIntent.DesktopQuitIntentKind;
  // Monotonic-ms time of an unconsumed powerMonitor "shutdown", or null.
  pendingShutdownIntentAtMs: number | null;
}

// A shutdown announcement is consumed once and expires, so it cannot relabel a later quit.
const PENDING_SHUTDOWN_INTENT_TTL_MS = 2 * 60 * 1000;

const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

function consumePendingShutdownIntent(
  quit: QuitState,
): DesktopQuitIntent.DesktopQuitDialogIntentKind {
  const announcedAtMs = quit.pendingShutdownIntentAtMs;
  quit.pendingShutdownIntentAtMs = null;
  if (announcedAtMs === null) return "quit";
  return monotonicMs() - announcedAtMs <= PENDING_SHUTDOWN_INTENT_TTL_MS ? "shutdown" : "quit";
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

/** Status reader and move request for the quit guard, or null when it does not apply here. */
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
    const requestMove = (reason: string) =>
      HttpClientRequest.bodyJsonUnsafe(
        HttpClientRequest.bearerToken(
          HttpClientRequest.post(new URL("/api/tess/entity/move", baseUrl).href),
          token,
        ),
        { reason },
      );
    const waitForMoveAway = Effect.fn("desktop.lifecycle.waitForMoveAway")(function* (
      localHostId: string,
      attempts: number,
    ) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        yield* Effect.sleep(500);
        const moved = yield* readStatus();
        if (DesktopQuitIntent.hasMovedAwayFrom(moved, localHostId)) return true;
      }
      return false;
    });
    return { execute, readStatus, requestMove, waitForMoveAway } as const;
  },
);

const tessQuitChoice = Effect.fn("desktop.lifecycle.tessQuitChoice")(function* (
  intentKind: DesktopQuitIntent.DesktopQuitDialogIntentKind,
  platform: NodeJS.Platform,
  quit: QuitState,
) {
  const dialogOption = yield* Effect.serviceOption(ElectronDialog.ElectronDialog);
  if (dialogOption._tag === "None") return "allow" as const;
  const preparation = yield* tessShutdownPreparation();
  if (preparation === null) return "allow" as const;
  const { execute, readStatus, requestMove, waitForMoveAway } = preparation;

  const status = yield* readStatus();
  const isLocalOwner = DesktopQuitIntent.isActiveLocalOwner(status);
  yield* logLifecycleInfo("tess quit guard status", {
    intentKind,
    guardEnabled: status !== null && status.policy?.shutdownGuardEnabled !== false,
    isLocalOwner,
  });
  if (!isLocalOwner || status?.policy?.shutdownGuardEnabled === false) {
    return "allow" as const;
  }
  const localHostId = status.localHostId;

  // A shutdown announcement may land after before-quit; upgrade only on it.
  let effectiveIntentKind = intentKind;
  if (effectiveIntentKind === "quit" && consumePendingShutdownIntent(quit) === "shutdown") {
    effectiveIntentKind = "shutdown";
    quit.activeIntentKind = "shutdown";
    yield* logLifecycleInfo("OS shutdown announced; using shutdown wording", {
      intentKind: "shutdown",
      source: "power-monitor",
    });
  }
  const copy = DesktopQuitIntent.desktopQuitDialogCopy(effectiveIntentKind);

  // Windows shutdowns cannot wait on a dialog: bounded move, then proceed.
  if (effectiveIntentKind === "shutdown" && platform === "win32") {
    yield* execute(requestMove(copy.moveReason));
    const moved = yield* waitForMoveAway(localHostId, 8);
    if (!moved) {
      yield* logLifecycleInfo("system ending: Tess handoff did not finish; proceeding", {
        intentKind: effectiveIntentKind,
      });
    }
    return "allow" as const;
  }

  // A failed dialog while this host owns Tess cancels; never assume consent.
  const choice = yield* dialogOption.value
    .showMessageBox({
      type: "warning",
      title: m(msg("Tess is active on this computer")),
      message: m(msg("Tess is active on this computer.")),
      detail: copy.detail,
      buttons: [copy.moveButton, copy.overrideButton, m(msg("Cancel"))],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: 2, checkboxChecked: false })));
  if (choice.response === 2) return "cancel" as const;
  if (choice.response === 1) return "allow" as const;

  yield* execute(requestMove(copy.moveReason));
  const moved = yield* waitForMoveAway(localHostId, 12);
  if (moved) return "allow" as const;
  const failed = yield* dialogOption.value
    .showMessageBox({
      type: "warning",
      title: m(msg("Tess could not move")),
      message: copy.failureMessage,
      detail: copy.failureDetail,
      buttons: [copy.overrideButton, m(msg("Cancel"))],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: 1, checkboxChecked: false })));
  return failed.response === 0 ? ("allow" as const) : ("cancel" as const);
});

/**
 * `query-session-end` can delay Windows while Tess moves; `session-end` is uncancellable.
 * Electron 44 has no custom shutdown-block-reason binding, so the handoff stays best-effort.
 */
const tessSessionEndMove = Effect.fn("desktop.lifecycle.tessSessionEndMove")(function* () {
  const preparation = yield* tessShutdownPreparation();
  if (preparation === null) return;
  const { execute, readStatus, requestMove, waitForMoveAway } = preparation;
  const status = yield* readStatus();
  if (
    !DesktopQuitIntent.isActiveLocalOwner(status) ||
    status?.policy?.shutdownGuardEnabled === false
  ) {
    return;
  }
  // Session end may be a logoff; the reason says so (see DesktopQuitIntent).
  const localHostId = status.localHostId;
  const copy = DesktopQuitIntent.desktopQuitIntentCopy("session-end");
  yield* execute(requestMove(copy.moveReason));
  const moved = yield* waitForMoveAway(localHostId, 8);
  if (!moved) {
    yield* logLifecycleInfo("session end: Tess handoff did not finish before Windows moved on", {
      intentKind: "session-end",
    });
  }
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
  platform: NodeJS.Platform,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received", {
          intentKind: quit.activeIntentKind,
          source: "before-quit",
        });
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (quit.phase === "choosing") {
    // A choice is already pending: no duplicate dialog and no force exit.
    void runEffect(
      logLifecycleInfo("before-quit ignored while quit choice is pending", {
        intentKind: quit.activeIntentKind,
        source: "before-quit",
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuitWhileChoosing")),
    );
    return;
  }
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, "before-quit"));
    return;
  }

  // Only a consumed powerMonitor "shutdown" labels this a shutdown.
  const staged = quit.phase === "staged";
  const intentKind = consumePendingShutdownIntent(quit);
  quit.activeIntentKind = staged ? "update" : intentKind;
  quit.phase = "choosing";
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* Ref.set(state.quitting, true);
      yield* logLifecycleInfo("before-quit received", {
        intentKind: quit.activeIntentKind,
        source: "before-quit",
        positiveShutdownEvidence: intentKind === "shutdown",
      });
      const tessChoice = staged
        ? "allow"
        : yield* tessQuitChoice(intentKind, platform, quit).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* logLifecycleError("quit choice failed; keeping the app running", {
                  intentKind,
                  cause,
                });
                return "cancel" as const;
              }),
            ),
          );
      if (quit.phase !== "choosing") {
        // The updater took over the quit while the choice was pending.
        yield* logLifecycleInfo("quit choice superseded; updater owns the quit", { intentKind });
        return "superseded" as const;
      }
      if (tessChoice === "cancel") {
        quit.phase = "running";
        yield* Ref.set(state.quitting, false);
        yield* logLifecycleInfo("quit cancelled; app stays running", {
          intentKind: quit.activeIntentKind,
        });
        return "cancelled" as const;
      }
      // Confirmed: only now does the stalled-shutdown recovery arm.
      yield* startWaitingForShutdown(quit);
      yield* logLifecycleInfo("quit confirmed; stopping Tess", {
        intentKind: quit.activeIntentKind,
      });
      yield* requestDesktopShutdownAndWait(
        electronWindow.destroyAll.pipe(
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before shutdown", { cause }),
          ),
        ),
      );
      return "confirmed" as const;
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).then(
    (outcome) => {
      // Only a completed confirmed quit re-enters quit; cancel/failure do not.
      if (outcome !== "confirmed" || quit.phase !== "waiting") return;
      quit.phase = "allowed";
      void runEffect(
        Effect.gen(function* () {
          const electronApp = yield* ElectronApp.ElectronApp;
          yield* electronApp.quit;
        }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
      ).catch(() => undefined);
    },
    (cause) =>
      void runEffect(
        Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          if (quit.phase === "choosing" || quit.phase === "running") {
            quit.phase = "running";
            yield* Ref.set(state.quitting, false);
            yield* logLifecycleError("quit attempt failed; app stays running", {
              intentKind,
              cause,
            });
          } else if (quit.phase === "waiting") {
            yield* logLifecycleError(
              "desktop shutdown failed after quit was confirmed; " +
                "a repeated quit can force exit once stalled",
              { intentKind, cause },
            );
          } else {
            yield* logLifecycleError("quit attempt failed", { intentKind, cause });
          }
        }),
      ).catch(() => undefined),
  );
}

function quitFromSignal(
  signal: "SIGINT" | "SIGTERM",
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "choosing") {
    void runEffect(
      logLifecycleInfo("process signal ignored while quit choice is pending", {
        intentKind: quit.activeIntentKind,
        signal,
      }),
    );
    return;
  }
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, signal));
    return;
  }
  if (quit.phase === "allowed") return;
  quit.activeIntentKind = "signal";
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* startWaitingForShutdown(quit);
      yield* logLifecycleInfo("process signal received", { signal, intentKind: "signal" });
      yield* requestDesktopShutdownAndWait();
      quit.phase = "allowed";
      yield* electronApp.quit;
    }).pipe(
      Effect.withSpan("desktop.lifecycle.processSignal"),
      Effect.catchCause((cause) =>
        logLifecycleError("process-signal shutdown failed", {
          signal,
          intentKind: "signal",
          cause,
        }),
      ),
    ),
  ).catch(() => undefined);
}

/** @public */
export const make = DesktopLifecycle.of({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason, channelSwitch) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      yield* Ref.set(state.quitting, true);
      const shutdown = requestDesktopShutdownAndWait();
      yield* channelSwitch ? shutdown.pipe(Effect.timeout(SHUTDOWN_STALL_THRESHOLD)) : shutdown;
      if (environment.isDevelopment && !channelSwitch) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: channelSwitch?.execPath ?? (yield* HostProcess.ExecutablePath),
        args: channelSwitch
          ? []
          : args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        const logged = logLifecycleError(error.message, { error });
        if (!channelSwitch) return logged;
        // Teardown may already have stopped the backend. Release the profile even if the dialog fails.
        return logged.pipe(
          Effect.andThen(channelSwitch.reportFailure),
          Effect.ensuring(electronApp.exit(1)),
        );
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
    const quit: QuitState = {
      phase: "running",
      waitingSinceNanos: 0n,
      activeIntentKind: "quit",
      pendingShutdownIntentAtMs: null,
    };
    // The installer watches this PID for one minute. A decision or a failed move may take longer.
    const state = yield* DesktopState.DesktopState;
    const stagedUpdateQuit = Effect.fn("DesktopLifecycle.prepareUpdateQuit")(function* <E>(
      prepare: Effect.Effect<void, E>,
    ) {
      if (quit.phase !== "running") return false;
      quit.phase = "choosing";
      quit.activeIntentKind = "update";
      return yield* tessQuitChoice("update", environment.platform, quit).pipe(
        Effect.provide(context),
        Effect.flatMap((choice) =>
          choice === "allow" && quit.phase === "choosing"
            ? prepare.pipe(
                Effect.andThen(() => {
                  quit.phase = "staged";
                  return electronApp.quit;
                }),
                Effect.as(true),
                Effect.uninterruptible,
              )
            : Effect.succeed(false),
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (
              (exit._tag === "Failure" || !exit.value) &&
              (quit.phase === "choosing" || quit.phase === "staged")
            ) {
              quit.phase = "running";
              quit.activeIntentKind = "quit";
            }
          }),
        ),
      );
    });
    yield* Effect.acquireRelease(Ref.set(state.stagedUpdateQuit, stagedUpdateQuit), () =>
      Ref.set(state.stagedUpdateQuit, null),
    );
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
      quit.activeIntentKind = "update";
      quit.pendingShutdownIntentAtMs = null;
      // This event is synchronous and the updater's quit proceeds as soon as
      // the listener returns, so a forked destroyAll would race the quit
      // and windows could still be open when the process exits (visible on
      // macOS). Destroy them inline.
      Effect.runSyncWith(context)(
        electronWindow.destroyAll.pipe(
          Effect.andThen(
            logLifecycleInfo("allowing updater-controlled quit", {
              intentKind: "update",
              source: "auto-updater",
            }),
          ),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      handleBeforeQuit(event, runEffect, quit, environment.platform);
    });
    // Record shutdown intent only; never quit from power events.
    const powerMonitorOption = yield* Effect.serviceOption(
      ElectronPowerMonitor.ElectronPowerMonitor,
    );
    if (powerMonitorOption._tag === "Some") {
      yield* powerMonitorOption.value.onSimpleEvent("shutdown", () => {
        quit.pendingShutdownIntentAtMs = monotonicMs();
        void runEffect(
          logLifecycleInfo("OS shutdown announced; recording quit intent", {
            intentKind: "shutdown",
            source: "power-monitor",
          }),
        );
      });
    }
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
            const attributes = {
              exitCode,
              quitPhase: quit.phase,
              intentKind: quit.activeIntentKind,
            };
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
            logLifecycleInfo("Windows session end queried; delaying for Tess handoff", {
              intentKind: "session-end",
              source: "query-session-end",
            }).pipe(Effect.withSpan("desktop.lifecycle.querySessionEnd")),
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
