/** @effect-diagnostics globalDate:skip-file tryCatchInEffectGen:skip-file */
import {
  ComputerUseError,
  type ComputerUseEvent,
  type ComputerUseMode,
  type ComputerUseDelegationAnswerInput,
  type ComputerUseDelegationResult,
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
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  BrowserExtensionService,
  isPrivateHost,
} from "../browserExtension/BrowserExtensionService.ts";
import { ScreenControlService } from "../screen/ScreenControlService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TessBrowserService } from "../tess/TessBrowserService.ts";
import { TessWorkerService, toTessWorkerView } from "../tess/TessWorkerService.ts";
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

const MODE_NAMES: Record<ComputerUseMode, string> = {
  privateBrowser: "Private browser",
  pairedBrowser: "Your browser",
  backgroundWorkspace: "Hidden workspace",
  delegatedAgent: "Hand off to agents",
  realScreen: "Your screen",
};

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

const BACKGROUND_PREPARATION_PATTERN =
  /\b(?:open|prepare|preload|load|arrange|position|stage)\b|\b(?:pull|bring) up\b|\b(?:keep|have|get) (?:it|them|this|that|things)? ?ready\b/i;

const BACKGROUND_WORK_PATTERN =
  /\b(?:run|execute|edit|change|fix|implement|build|write|refactor|migrate|review|deploy|debug|investigate|complete|finish|continue|code|commit|push)\b|\b(?:pull request|pr|long[- ]running|background job)\b|\bwork(?:ing)? on\b|\b(?:handle|take care of)\b/i;

const BACKGROUND_CONTEXT_PATTERN = /\bbackground\b|\bahead of time\b|\bfor later\b/i;

const BACKGROUND_WORK_REASON =
  "This is real background work, so Tess delegates it to a T3 coding agent instead of driving the limited background workspace.";

const isExplicitBackgroundWork = (task: string) =>
  BACKGROUND_CONTEXT_PATTERN.test(task) && BACKGROUND_WORK_PATTERN.test(task);

const isBackgroundPreparation = (task: string) =>
  BACKGROUND_PREPARATION_PATTERN.test(task) && !BACKGROUND_WORK_PATTERN.test(task);

const narrowBackgroundMode = (choice: { mode: ComputerUseMode; reason: string }, task: string) => {
  if (choice.mode !== "backgroundWorkspace") return choice;
  if (isBackgroundPreparation(task)) {
    return {
      mode: "backgroundWorkspace" as const,
      reason:
        "The request only opens, prepares, or arranges something for later, so it fits Tess's narrow background workspace.",
    };
  }
  return {
    mode: "delegatedAgent" as const,
    reason: BACKGROUND_WORK_REASON,
  };
};

const workerTargetState = (phase: string): ComputerUseTarget["state"] => {
  switch (phase) {
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "waiting_for_approval":
    case "needs_input":
      return "waiting";
    case "failed":
      return "failed";
    case "completed":
    case "stopped":
      return "stopped";
    default:
      return "active";
  }
};

const inferredMode = (input: ComputerUseRouteInput): { mode: ComputerUseMode; reason: string } => {
  if (input.preferredMode !== undefined) {
    if (input.preferredMode !== "realScreen" && isExplicitBackgroundWork(input.task)) {
      return { mode: "delegatedAgent", reason: BACKGROUND_WORK_REASON };
    }
    return narrowBackgroundMode(
      { mode: input.preferredMode, reason: "You or Tess explicitly chose this surface." },
      input.task,
    );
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
  if (isExplicitBackgroundWork(text)) {
    return { mode: "delegatedAgent", reason: BACKGROUND_WORK_REASON };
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
  return narrowBackgroundMode(
    {
      mode: "backgroundWorkspace",
      reason: "The task does not require the visible screen, so it starts hidden by default.",
    },
    input.task,
  );
};

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  {
    readonly route: (
      input: ComputerUseRouteInput,
    ) => Effect.Effect<ComputerUseRouteResult, ComputerUseError>;
    readonly answerDelegation: (
      input: ComputerUseDelegationAnswerInput,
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
  const workers = yield* TessWorkerService;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const disabledModes = Option.match(settings, {
    onNone: () => Effect.succeed<ReadonlyArray<ComputerUseMode>>([]),
    onSome: (service) =>
      service.getSettings.pipe(
        Effect.map((value) => value.tessComputerUseDisabledModes),
        Effect.orElseSucceed((): ReadonlyArray<ComputerUseMode> => []),
      ),
  });
  const events = yield* PubSub.unbounded<ComputerUseEvent>();
  const lastRouteRef = yield* Ref.make<ComputerUseRouteResult | null>(null);
  const delegatedWorkerRefs = yield* Ref.make<ReadonlySet<string>>(new Set());
  const pendingDelegationTaskRef = yield* Ref.make<string | null>(null);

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

    const workerRefs = yield* Ref.get(delegatedWorkerRefs);
    if (workerRefs.size > 0) {
      const workerState = yield* settle(workers.state);
      if (workerState.ok) {
        for (const worker of workerState.value.workers) {
          if (!workerRefs.has(worker.worker)) continue;
          if (
            worker.phase !== "starting" &&
            worker.phase !== "running" &&
            worker.phase !== "waiting_for_approval" &&
            worker.phase !== "needs_input"
          )
            continue;
          targets.push(
            target(
              "delegatedAgent",
              worker.worker,
              workerTargetState(worker.phase),
              `T3 coding agent: ${worker.project}`,
              worker.title,
            ),
          );
        }
      }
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
    if ((yield* disabledModes).includes(choice.mode)) {
      return yield* fail(
        `${MODE_NAMES[choice.mode]} is turned off for Tess on this machine. Turn it on in Tess Home to use it.`,
      );
    }
    const complete = (
      routeTarget: ComputerUseTarget,
      options: {
        readonly result?: unknown;
        readonly delegation?: ComputerUseDelegationResult;
      } = {},
    ) =>
      rememberRoute({
        mode: choice.mode,
        target: routeTarget,
        reason: choice.reason,
        ...(options.result === undefined ? {} : { result: options.result }),
        ...(options.delegation === undefined ? {} : { delegation: options.delegation }),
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
          { result },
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
          { result: session },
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
          { result: snapshot },
        );
      }
      case "delegatedAgent": {
        const outcome = yield* workers
          .startWorker({ task: input.task, request: input.task })
          .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        if (outcome.type === "clarification") {
          yield* Ref.set(pendingDelegationTaskRef, input.task);
          const candidates = outcome.candidates.map((candidate) => ({
            repo: candidate.spokenName,
            confidence: candidate.confidence,
            evidence: candidate.evidence.map((item) => item.detail),
            machines: [
              ...new Set(
                candidate.projects.map((project) => project.environmentId ?? "this machine"),
              ),
            ],
          }));
          return yield* complete(
            target(
              "delegatedAgent",
              "delegation-clarification",
              "waiting",
              "T3 coding agent",
              outcome.question,
            ),
            {
              delegation: {
                _tag: "clarification",
                question: outcome.question,
                candidates,
              },
            },
          );
        }
        yield* Ref.set(pendingDelegationTaskRef, null);
        const worker = toTessWorkerView(outcome.worker);
        yield* Ref.update(delegatedWorkerRefs, (refs) => new Set(refs).add(outcome.worker.handle));
        return yield* complete(
          target(
            "delegatedAgent",
            outcome.worker.handle,
            workerTargetState(outcome.worker.phase),
            `T3 coding agent: ${outcome.worker.spokenProject}`,
            outcome.worker.title,
          ),
          {
            result: worker,
            delegation: {
              _tag: "started",
              worker,
              evidence: [...outcome.evidence],
            },
          },
        );
      }
      case "realScreen": {
        const snapshot = yield* realScreen
          .start({ label: input.task.slice(0, 120) })
          .pipe(Effect.mapError((cause) => routeError("route", choice.mode, cause)));
        return yield* complete(
          target("realScreen", snapshot.sessionId, snapshot.state, "Real screen"),
          { result: snapshot },
        );
      }
    }
  });

  const answerDelegation = Effect.fn("ComputerUseService.answerDelegation")(function* (
    input: ComputerUseDelegationAnswerInput,
  ) {
    const pendingTask = yield* Ref.get(pendingDelegationTaskRef);
    if (pendingTask === null) {
      return yield* new ComputerUseError({
        operation: "answerDelegation",
        mode: "delegatedAgent",
        reason: "No delegation clarification is waiting for an answer.",
      });
    }
    const outcome = yield* workers
      .startWorker({
        task: pendingTask,
        request: `${pendingTask}\n\nThe user answered the project clarification: ${input.answer}`,
        repo: input.answer,
      })
      .pipe(Effect.mapError((cause) => routeError("answerDelegation", "delegatedAgent", cause)));
    const reason = "The clarification answer was applied to the delegated T3 coding agent route.";
    if (outcome.type === "clarification") {
      const candidates = outcome.candidates.map((candidate) => ({
        repo: candidate.spokenName,
        confidence: candidate.confidence,
        evidence: candidate.evidence.map((item) => item.detail),
        machines: [
          ...new Set(candidate.projects.map((project) => project.environmentId ?? "this machine")),
        ],
      }));
      return yield* rememberRoute({
        mode: "delegatedAgent",
        target: target(
          "delegatedAgent",
          "delegation-clarification",
          "waiting",
          "T3 coding agent",
          outcome.question,
        ),
        reason,
        delegation: {
          _tag: "clarification",
          question: outcome.question,
          candidates,
        },
      });
    }
    yield* Ref.set(pendingDelegationTaskRef, null);
    const worker = toTessWorkerView(outcome.worker);
    yield* Ref.update(delegatedWorkerRefs, (refs) => new Set(refs).add(outcome.worker.handle));
    return yield* rememberRoute({
      mode: "delegatedAgent",
      target: target(
        "delegatedAgent",
        outcome.worker.handle,
        workerTargetState(outcome.worker.phase),
        `T3 coding agent: ${outcome.worker.spokenProject}`,
        outcome.worker.title,
      ),
      reason,
      result: worker,
      delegation: {
        _tag: "started",
        worker,
        evidence: [...outcome.evidence],
      },
    });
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

    const workerRefs = yield* Ref.get(delegatedWorkerRefs);
    if (workerRefs.size > 0) {
      const workerState = yield* settle(workers.state);
      if (workerState.ok) {
        yield* Effect.forEach(
          workerState.value.workers.filter(
            (worker) =>
              workerRefs.has(worker.worker) &&
              (worker.phase === "starting" ||
                worker.phase === "running" ||
                worker.phase === "waiting_for_approval" ||
                worker.phase === "needs_input"),
          ),
          (worker) =>
            settle(
              workers.stopWorker(worker.worker, input.reason ?? "computer-use kill switch"),
            ).pipe(
              Effect.flatMap((outcome) =>
                outcome.ok
                  ? markStopped(
                      target(
                        "delegatedAgent",
                        worker.worker,
                        workerTargetState(worker.phase),
                        `T3 coding agent: ${worker.project}`,
                        worker.title,
                      ),
                    ).pipe(
                      Effect.andThen(
                        Ref.update(delegatedWorkerRefs, (refs) => {
                          const next = new Set(refs);
                          next.delete(worker.worker);
                          return next;
                        }),
                      ),
                    )
                  : recordError("delegatedAgent", worker.worker, outcome.message).pipe(
                      Effect.asVoid,
                    ),
              ),
            ),
          { discard: true },
        );
      } else {
        yield* recordError("delegatedAgent", undefined, workerState.message);
      }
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
    answerDelegation,
    status,
    stopAll,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(ComputerUseService, make);
