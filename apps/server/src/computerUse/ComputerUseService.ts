/** @effect-diagnostics globalDate:skip-file tryCatchInEffectGen:skip-file */
import {
  ComputerUseError,
  type ComputerUseEvent,
  type ComputerUseMode,
  type ComputerUseRouteInput,
  type ComputerUseRouteResult,
  type ComputerUseStatusInput,
  type ComputerUseStatusResult,
  type ComputerUseStopAllInput,
  type ComputerUseStopAllResult,
  type ComputerUseTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  BrowserExtensionService,
  isPrivateHost,
} from "../browserExtension/BrowserExtensionService.ts";
import { ScreenControlService } from "../screen/ScreenControlService.ts";
import { TessBrowserService } from "../tess/TessBrowserService.ts";
import { BackgroundWorkspaceService } from "../workspace/background/BackgroundWorkspaceService.ts";

const now = () => new Date().toISOString();
const message = (cause: unknown) =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

const target = (
  mode: ComputerUseMode,
  targetId: string,
  state: ComputerUseTarget["state"],
  label?: string,
  detail?: string,
): ComputerUseTarget => ({
  mode,
  targetId,
  state,
  ...(label === undefined ? {} : { label }),
  ...(detail === undefined ? {} : { detail }),
  updatedAt: now(),
});

type Settlement<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

const settle = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<Settlement<A>, never> =>
  effect.pipe(
    Effect.map((value): Settlement<A> => ({ ok: true, value })),
    Effect.catch((error) => Effect.succeed<Settlement<A>>({ ok: false, message: message(error) })),
  );

const routeError = (operation: string, mode: ComputerUseMode, cause: unknown) =>
  new ComputerUseError({ operation, mode, reason: message(cause), cause });

const negated = (text: string, index: number) => {
  const before = text.slice(0, index);
  const negation = /\b(?:do not|don't|never|without|avoid)\b/g;
  let last: RegExpExecArray | null = null;
  for (const match of before.matchAll(negation)) last = match;
  if (last === null) return false;
  const between = before.slice((last.index ?? 0) + last[0].length);
  return !/[.!?;\n]/.test(between);
};

const positiveMatch = (text: string, pattern: RegExp) => {
  for (const match of text.matchAll(pattern)) {
    if (!negated(text, match.index ?? 0)) return true;
  }
  return false;
};

const inferredMode = (input: ComputerUseRouteInput): { mode: ComputerUseMode; reason: string } => {
  if (input.preferredMode !== undefined) {
    return { mode: input.preferredMode, reason: "You or Tess explicitly chose this surface." };
  }
  const text = input.task.toLowerCase();
  if (
    positiveMatch(text, /\b(?:my|real|visible|this) screen\b/gi) ||
    positiveMatch(text, /\bmove (?:the )?(?:mouse|cursor)\b/gi) ||
    positiveMatch(text, /\bwhat(?:'s| is) on (?:my )?screen\b/gi)
  ) {
    return {
      mode: "realScreen",
      reason: "The task explicitly asks for the visible screen or mouse.",
    };
  }
  if (
    positiveMatch(text, /\b(?:my|real|existing) browser\b/gi) ||
    positiveMatch(text, /\bmy tabs?\b/gi) ||
    positiveMatch(text, /\blogged[- ]in\b/gi)
  ) {
    return {
      mode: "pairedBrowser",
      reason: "The task needs the user's signed-in browser or existing tabs.",
    };
  }
  if (input.url !== undefined) {
    return {
      mode: "privateBrowser",
      reason: "The task is web work that does not need the user's signed-in browser.",
    };
  }
  return {
    mode: "backgroundWorkspace",
    reason: "The task does not require the visible screen, so it starts hidden by default.",
  };
};

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  {
    readonly route: (
      input: ComputerUseRouteInput,
    ) => Effect.Effect<ComputerUseRouteResult, ComputerUseError>;
    readonly status: (
      input: ComputerUseStatusInput,
    ) => Effect.Effect<ComputerUseStatusResult, ComputerUseError>;
    readonly stopAll: (
      input: ComputerUseStopAllInput,
    ) => Effect.Effect<ComputerUseStopAllResult, ComputerUseError>;
    readonly events: Stream.Stream<ComputerUseEvent>;
  }
>()("t3/computerUse/ComputerUseService") {}

const make = Effect.gen(function* () {
  const privateBrowser = yield* TessBrowserService;
  const pairedBrowser = yield* BrowserExtensionService;
  const backgroundWorkspace = yield* BackgroundWorkspaceService;
  const realScreen = yield* ScreenControlService;
  const events = yield* PubSub.unbounded<ComputerUseEvent>();
  const lastRouteRef = yield* Ref.make<ComputerUseRouteResult | null>(null);

  const publish = (event: ComputerUseEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);

  const collectTargets = Effect.gen(function* () {
    const targets: Array<ComputerUseTarget> = [];
    const privateState = yield* settle(privateBrowser.browserState);
    if (privateState.ok && privateState.value.running) {
      targets.push(
        target(
          "privateBrowser",
          "private-browser",
          "active",
          "Tess private Chromium",
          `${privateState.value.tabs.length} tab${privateState.value.tabs.length === 1 ? "" : "s"}`,
        ),
      );
    }

    const extensionStatus = yield* settle(pairedBrowser.status);
    if (extensionStatus.ok) {
      for (const session of extensionStatus.value.sessions) {
        if (
          session.state !== "active" &&
          session.state !== "handoff" &&
          session.state !== "stopping" &&
          session.state !== "failed"
        )
          continue;
        targets.push(
          target(
            "pairedBrowser",
            session.sessionId,
            session.state,
            "Paired real browser",
            session.tabs[0]?.title ?? session.tabs[0]?.url,
          ),
        );
      }
    }

    const workspaceStatus = yield* settle(backgroundWorkspace.status({}));
    if (workspaceStatus.ok) {
      for (const session of workspaceStatus.value.sessions) {
        if (
          session.state !== "starting" &&
          session.state !== "running" &&
          session.state !== "paused" &&
          session.state !== "stopping"
        )
          continue;
        targets.push(
          target(
            "backgroundWorkspace",
            session.id,
            session.state,
            session.label,
            session.display === null
              ? undefined
              : `${session.display.width}x${session.display.height}`,
          ),
        );
      }
    }

    const screenStatus = yield* settle(realScreen.status({}));
    if (screenStatus.ok && screenStatus.value !== null) {
      targets.push(
        target(
          "realScreen",
          screenStatus.value.sessionId,
          screenStatus.value.state,
          "Real screen",
          `${screenStatus.value.windows.length} visible window${screenStatus.value.windows.length === 1 ? "" : "s"}`,
        ),
      );
    }
    return targets;
  });

  const status = Effect.fn("ComputerUseService.status")(function* (_input: ComputerUseStatusInput) {
    const targets = yield* collectTargets;
    const lastRoute = yield* Ref.get(lastRouteRef);
    return { targets, lastRoute } satisfies ComputerUseStatusResult;
  });

  const statusEvent = status({}).pipe(
    Effect.flatMap((value) => publish({ type: "status", status: value })),
    Effect.ignore,
  );

  const rememberRoute = (route: ComputerUseRouteResult) =>
    Ref.set(lastRouteRef, route).pipe(
      Effect.andThen(publish({ type: "route", route })),
      Effect.andThen(statusEvent),
      Effect.as(route),
    );

  const route = Effect.fn("ComputerUseService.route")(function* (input: ComputerUseRouteInput) {
    const choice = inferredMode(input);
    const fail = (cause: unknown) => Effect.fail(routeError("route", choice.mode, cause));
    const complete = (routeTarget: ComputerUseTarget, result?: unknown) =>
      rememberRoute({
        mode: choice.mode,
        target: routeTarget,
        reason: choice.reason,
        ...(result === undefined ? {} : { result }),
      });

    switch (choice.mode) {
      case "privateBrowser": {
        const result =
          input.url === undefined
            ? undefined
            : yield* privateBrowser
                .executeBrowser({ action: "open", url: input.url, newTab: false })
                .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        const state = yield* privateBrowser.browserState.pipe(
          Effect.mapError((cause) => routeError("route", choice.mode, cause)),
        );
        return yield* complete(
          target(
            "privateBrowser",
            "private-browser",
            state.running ? "active" : "failed",
            "Tess private Chromium",
            input.url,
          ),
          result,
        );
      }
      case "pairedBrowser": {
        if (input.url === undefined) {
          return yield* fail("Paired-browser control needs a URL so site permissions stay scoped.");
        }
        let origins = input.allowedOrigins;
        if (origins === undefined || origins.length === 0) {
          let parsed: URL;
          try {
            parsed = new URL(input.url);
          } catch {
            return yield* fail("The paired-browser URL is not a valid HTTP or HTTPS address.");
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return yield* fail("The paired-browser URL is not a valid HTTP or HTTPS address.");
          }
          if (isPrivateHost(parsed.hostname)) {
            return yield* fail(
              "Private and local network addresses are not inferred for the paired real browser. Name explicit allowed sites if the user approves one.",
            );
          }
          origins = [parsed.host];
        }
        const session = yield* pairedBrowser
          .open({ url: input.url, allowedOrigins: origins })
          .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        return yield* complete(
          target(
            "pairedBrowser",
            session.sessionId,
            session.state,
            "Paired real browser",
            input.url,
          ),
          session,
        );
      }
      case "backgroundWorkspace": {
        const snapshot = yield* backgroundWorkspace
          .start({
            label: input.task.slice(0, 160),
            ...(input.url === undefined ? {} : { browser: { url: input.url } }),
          })
          .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        return yield* complete(
          target("backgroundWorkspace", snapshot.id, snapshot.state, snapshot.label, input.url),
          snapshot,
        );
      }
      case "realScreen": {
        const snapshot = yield* realScreen
          .start({ label: input.task.slice(0, 120) })
          .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        return yield* complete(
          target("realScreen", snapshot.sessionId, snapshot.state, "Real screen"),
          snapshot,
        );
      }
    }
  });

  const stopAll = Effect.fn("ComputerUseService.stopAll")(function* (
    input: ComputerUseStopAllInput,
  ) {
    const stoppedRef = yield* Ref.make<Array<ComputerUseTarget>>([]);
    const errorsRef = yield* Ref.make<
      Array<{ mode: ComputerUseMode; targetId?: string; message: string }>
    >([]);
    const markStopped = (item: ComputerUseTarget) =>
      Ref.update(stoppedRef, (items) => [
        ...items,
        { ...item, state: "stopped" as const, updatedAt: now() },
      ]);
    const recordError = (mode: ComputerUseMode, targetId: string | undefined, cause: unknown) =>
      Ref.update(errorsRef, (items) => [
        ...items,
        {
          mode,
          ...(targetId === undefined ? {} : { targetId }),
          message: message(cause),
        },
      ]);
    const stopTarget = <E>(
      item: ComputerUseTarget,
      effect: Effect.Effect<unknown, E>,
    ): Effect.Effect<void> =>
      settle(effect).pipe(
        Effect.flatMap((outcome) =>
          outcome.ok
            ? markStopped(item).pipe(Effect.asVoid)
            : recordError(item.mode, item.targetId, outcome.message).pipe(Effect.asVoid),
        ),
      );

    const privateState = yield* settle(privateBrowser.browserState);
    if (privateState.ok && privateState.value.running) {
      const item = target("privateBrowser", "private-browser", "active", "Tess private Chromium");
      yield* stopTarget(item, privateBrowser.closeBrowser);
    } else if (!privateState.ok) {
      yield* recordError("privateBrowser", "private-browser", privateState.message);
    }
    const drawingClosed = yield* settle(privateBrowser.closeExcalidraw);
    if (!drawingClosed.ok) {
      yield* recordError("privateBrowser", "excalidraw", drawingClosed.message);
    }

    const sharedTabsRevoked = yield* settle(pairedBrowser.revokeSharedTabs({}));
    if (!sharedTabsRevoked.ok) {
      yield* recordError("pairedBrowser", undefined, sharedTabsRevoked.message);
    }

    const extensionStatus = yield* settle(pairedBrowser.status);
    if (extensionStatus.ok) {
      const sessions = extensionStatus.value.sessions.filter(
        (session) =>
          session.state === "active" ||
          session.state === "handoff" ||
          session.state === "stopping" ||
          session.state === "failed",
      );
      yield* Effect.forEach(
        sessions,
        (session) =>
          stopTarget(
            target("pairedBrowser", session.sessionId, session.state, "Paired real browser"),
            pairedBrowser.stop({
              sessionId: session.sessionId,
              reason: input.reason ?? "kill switch",
            }),
          ),
        { discard: true },
      );
    } else {
      yield* recordError("pairedBrowser", undefined, extensionStatus.message);
    }

    const workspaceStatus = yield* settle(backgroundWorkspace.status({}));
    if (workspaceStatus.ok) {
      const sessions = workspaceStatus.value.sessions.filter(
        (session) =>
          session.state === "starting" ||
          session.state === "running" ||
          session.state === "paused" ||
          session.state === "stopping",
      );
      yield* Effect.forEach(
        sessions,
        (session) =>
          stopTarget(
            target("backgroundWorkspace", session.id, session.state, session.label),
            backgroundWorkspace.stop({
              sessionId: session.id,
              panic: true,
            }),
          ),
        { discard: true },
      );
    } else {
      yield* recordError("backgroundWorkspace", undefined, workspaceStatus.message);
    }

    const screenStatus = yield* settle(realScreen.status({}));
    if (screenStatus.ok && screenStatus.value !== null) {
      yield* stopTarget(
        target("realScreen", screenStatus.value.sessionId, screenStatus.value.state, "Real screen"),
        realScreen.stop({
          sessionId: screenStatus.value.sessionId,
          reason: input.reason ?? "kill switch",
          panic: true,
        }),
      );
    } else if (!screenStatus.ok) {
      yield* recordError("realScreen", undefined, screenStatus.message);
    }

    const stopped = yield* Ref.get(stoppedRef);
    const errors = yield* Ref.get(errorsRef);
    const result = { stopped, errors, stoppedAt: now() } satisfies ComputerUseStopAllResult;
    yield* publish({ type: "stopAll", result });
    yield* statusEvent;
    return result;
  });

  yield* Effect.addFinalizer(() => PubSub.shutdown(events));

  return ComputerUseService.of({
    route,
    status,
    stopAll,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(ComputerUseService, make);
