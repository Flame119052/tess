// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- The native workspace helper shares wall-clock timestamps and paths with the host.
import * as NodeCrypto from "node:crypto";

import {
  BackgroundWorkspaceError,
  type BackgroundWorkspaceActInput,
  type BackgroundWorkspaceAuditEntry,
  type BackgroundWorkspaceEvent,
  type BackgroundWorkspaceInspection,
  type BackgroundWorkspaceSnapshot,
  type BackgroundWorkspaceSnapshotInput,
  type BackgroundWorkspaceStartInput,
  type BackgroundWorkspaceStatusInput,
  type BackgroundWorkspaceStatusResult,
  type BackgroundWorkspaceStopInput,
  type BackgroundWorkspaceWindow,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as TessWorkspaceNative from "./TessWorkspaceNative.ts";

interface SessionRecord {
  snapshot: BackgroundWorkspaceSnapshot;
  native: TessWorkspaceNative.TessWorkspaceNativeSession;
  browserScope: McpInvocationContext.McpThreadInvocationScope | undefined;
  ownedPids: Set<number>;
  allowedApps: ReadonlyArray<string>;
}

const MAX_AUDIT_ENTRIES = 80;
const DEFAULT_ALLOWED_APPS = ["com.apple.TextEdit", "com.apple.calculator", "com.apple.Safari"];

export class BackgroundWorkspaceService extends Context.Service<
  BackgroundWorkspaceService,
  {
    readonly start: (
      input: BackgroundWorkspaceStartInput,
    ) => Effect.Effect<BackgroundWorkspaceSnapshot, BackgroundWorkspaceError>;
    readonly status: (
      input: BackgroundWorkspaceStatusInput,
    ) => Effect.Effect<BackgroundWorkspaceStatusResult, BackgroundWorkspaceError>;
    readonly snapshot: (
      input: BackgroundWorkspaceSnapshotInput,
    ) => Effect.Effect<BackgroundWorkspaceInspection, BackgroundWorkspaceError>;
    readonly act: (
      input: BackgroundWorkspaceActInput,
    ) => Effect.Effect<BackgroundWorkspaceSnapshot, BackgroundWorkspaceError>;
    readonly stop: (
      input: BackgroundWorkspaceStopInput,
    ) => Effect.Effect<BackgroundWorkspaceSnapshot, BackgroundWorkspaceError>;
    readonly events: Stream.Stream<BackgroundWorkspaceEvent>;
  }
>()("t3/workspace/background/BackgroundWorkspaceService") {}

const now = () => new Date().toISOString();
const isBackgroundWorkspaceError = Schema.is(BackgroundWorkspaceError);
const error = (operation: string, reason: string, sessionId?: string) =>
  new BackgroundWorkspaceError({
    operation,
    ...(sessionId === undefined ? {} : { sessionId }),
    reason,
  });
const failError = (operation: string, reason: string, sessionId?: string) =>
  Effect.fail(error(operation, reason, sessionId));

const audit = (
  snapshot: BackgroundWorkspaceSnapshot,
  input: Omit<BackgroundWorkspaceAuditEntry, "id" | "at">,
): BackgroundWorkspaceSnapshot => ({
  ...snapshot,
  updatedAt: now(),
  audit: [...snapshot.audit, { id: NodeCrypto.randomUUID(), at: now(), ...input }].slice(
    -MAX_AUDIT_ENTRIES,
  ),
});

const frameFromUnknown = (value: unknown): BackgroundWorkspaceWindow["frame"] | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const frame = value as Record<string, unknown>;
  return typeof frame.x === "number" &&
    typeof frame.y === "number" &&
    typeof frame.width === "number" &&
    typeof frame.height === "number"
    ? {
        x: frame.x,
        y: frame.y,
        width: Math.max(1, Math.round(frame.width)),
        height: Math.max(1, Math.round(frame.height)),
      }
    : undefined;
};

const windowFromUnknown = (value: unknown): BackgroundWorkspaceWindow | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const input = value as Record<string, unknown>;
  if (
    typeof input.windowId !== "number" ||
    typeof input.pid !== "number" ||
    typeof input.appName !== "string"
  ) {
    return undefined;
  }
  const title = typeof input.title === "string" ? input.title : "";
  const frame = frameFromUnknown(input.frame);
  return {
    windowId: input.windowId,
    pid: input.pid,
    appName: input.appName.slice(0, 256) || "Application",
    title: title.slice(0, 512),
    ...(frame === undefined ? {} : { frame }),
  };
};

const permission = (value: unknown): "granted" | "denied" | "not-determined" | "unknown" =>
  value === "granted" || value === "denied" || value === "not-determined" ? value : "unknown";

const displayFromUnknown = (value: unknown): BackgroundWorkspaceSnapshot["display"] => {
  if (typeof value !== "object" || value === null) return null;
  const input = value as Record<string, unknown>;
  if (
    typeof input.displayId !== "number" ||
    typeof input.width !== "number" ||
    typeof input.height !== "number" ||
    typeof input.frame !== "object" ||
    input.frame === null
  ) {
    return null;
  }
  const frame = input.frame as Record<string, unknown>;
  if (
    typeof frame.x !== "number" ||
    typeof frame.y !== "number" ||
    typeof frame.width !== "number" ||
    typeof frame.height !== "number"
  ) {
    return null;
  }
  return {
    displayId: input.displayId,
    width: input.width,
    height: input.height,
    frame: {
      x: frame.x,
      y: frame.y,
      width: Math.max(1, frame.width),
      height: Math.max(1, frame.height),
    },
  };
};

const make = Effect.gen(function* () {
  const nativeHost = yield* TessWorkspaceNative.TessWorkspaceNative;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const sessions = new Map<string, SessionRecord>();
  const events = yield* PubSub.unbounded<BackgroundWorkspaceEvent>();
  const lock = yield* Semaphore.make(1);

  const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect);
  const publish = (snapshot: BackgroundWorkspaceSnapshot) =>
    PubSub.publish(events, { _tag: "upserted", snapshot }).pipe(Effect.asVoid);
  const getSession = (sessionId: string, operation: string) =>
    Effect.suspend(() => {
      const session = sessions.get(sessionId);
      return session === undefined
        ? Effect.fail(
            error(operation, `No background workspace session ${sessionId} exists.`, sessionId),
          )
        : Effect.succeed(session);
    });
  const updateSession = (
    session: SessionRecord,
    update: (snapshot: BackgroundWorkspaceSnapshot) => BackgroundWorkspaceSnapshot,
  ) => {
    session.snapshot = update(session.snapshot);
    return publish(session.snapshot).pipe(Effect.as(session.snapshot));
  };

  const browserInvoke = Effect.fn("BackgroundWorkspaceService.browserInvoke")(function* <A>(
    session: SessionRecord,
    operation: "open" | "close" | "navigate" | "snapshot" | "click" | "type" | "press" | "scroll",
    input: unknown,
    tabId?: PreviewTabId,
  ) {
    if (session.browserScope === undefined) {
      return yield* failError(
        "browser",
        "This workspace has no thread-backed browser control scope. Start it from an agent thread.",
        session.snapshot.id,
      );
    }
    return yield* broker
      .invoke<A>({
        scope: session.browserScope,
        operation,
        input,
        ...(tabId === undefined ? {} : { tabId }),
      })
      .pipe(Effect.mapError((cause) => error("browser", cause.message, session.snapshot.id)));
  });

  const requireBrowserTab = (
    session: SessionRecord,
    operation: string,
    explicitTabId?: PreviewTabId,
  ) =>
    Effect.suspend(() => {
      const tabId = explicitTabId ?? session.snapshot.browserTabs[0]?.tabId;
      if (tabId === undefined) {
        return Effect.fail(
          error(operation, "The workspace has no background browser tab.", session.snapshot.id),
        );
      }
      if (!session.snapshot.browserTabs.some((tab) => tab.tabId === tabId)) {
        return Effect.fail(
          error(
            operation,
            `Browser tab ${tabId} is not owned by this workspace.`,
            session.snapshot.id,
          ),
        );
      }
      return Effect.succeed(tabId);
    });

  const closeBrowserTabs = (session: SessionRecord) =>
    Effect.forEach(
      session.snapshot.browserTabs,
      (tab) => browserInvoke(session, "close", {}, tab.tabId).pipe(Effect.ignore),
      { discard: true },
    );

  const start = Effect.fn("BackgroundWorkspaceService.start")(function* (
    input: BackgroundWorkspaceStartInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const sessionId = `workspace-${NodeCrypto.randomUUID()}`;
        if (!nativeHost.available) {
          return yield* failError(
            "start",
            "The isolated macOS workspace helper is unavailable on this host.",
            sessionId,
          );
        }
        const native = yield* nativeHost.start({
          sessionId,
          width: input.width ?? 1440,
          height: input.height ?? 900,
        });
        const nativeStatus = yield* native.status();
        const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
        const browserScope =
          Option.isSome(invocation) && invocation.value.thread !== undefined
            ? ({
                ...invocation.value,
                thread: {
                  ...invocation.value.thread,
                  providerSessionId: `${invocation.value.thread.providerSessionId}:workspace:${sessionId}`,
                },
                capabilities: new Set([...invocation.value.capabilities, "preview"]),
                requestNamespace: `workspace-${sessionId}`,
              } as McpInvocationContext.McpThreadInvocationScope)
            : undefined;
        if (input.browser !== undefined && browserScope === undefined) {
          yield* native.stop();
          return yield* failError(
            "start",
            "A background browser workspace must be started by an agent thread so browser tabs stay owned by that thread.",
            sessionId,
          );
        }
        const createdAt = now();
        let snapshot: BackgroundWorkspaceSnapshot = {
          id: sessionId,
          threadId: browserScope?.thread.threadId ?? input.threadId ?? null,
          label: input.label ?? "Background workspace",
          state: "running",
          createdAt,
          updatedAt: createdAt,
          nativeAvailable: true,
          degraded: false,
          diagnostics: [],
          permissions: {
            screenRecording: permission(nativeStatus.permissions.screenRecording),
            accessibility: permission(nativeStatus.permissions.accessibility),
          },
          display: displayFromUnknown(nativeStatus.display),
          windows: [],
          browserTabs: [],
          audit: [],
        };
        const session: SessionRecord = {
          snapshot,
          native,
          browserScope,
          ownedPids: new Set(),
          allowedApps: input.allowedApps ?? DEFAULT_ALLOWED_APPS,
        };
        sessions.set(sessionId, session);
        if (input.browser !== undefined) {
          const openedExit = yield* Effect.exit(
            browserInvoke<PreviewAutomationStatus>(session, "open", {
              ...(input.browser.url === undefined ? {} : { url: input.browser.url }),
              open: false,
              reuseExistingTab: false,
            }),
          );
          if (openedExit._tag === "Failure") {
            sessions.delete(sessionId);
            yield* native.stop();
            return yield* error("start", Cause.pretty(openedExit.cause), sessionId);
          }
          const opened = openedExit.value;
          if (opened.tabId !== null) {
            snapshot = {
              ...snapshot,
              browserTabs: [{ tabId: opened.tabId, url: opened.url, title: opened.title }],
            };
            session.snapshot = snapshot;
          }
        }
        yield* publish(session.snapshot);
        return session.snapshot;
      }),
    );
  });

  const status = Effect.fn("BackgroundWorkspaceService.status")(function* (
    input: BackgroundWorkspaceStatusInput,
  ) {
    if (input.sessionId !== undefined) {
      const session = yield* getSession(input.sessionId, "status");
      const nativeStatus = yield* session.native.status();
      const windows = (nativeStatus.windows ?? [])
        .map(windowFromUnknown)
        .filter((window) => window !== undefined);
      session.ownedPids = new Set(nativeStatus.ownedPids);
      session.snapshot = {
        ...session.snapshot,
        updatedAt: now(),
        permissions: {
          screenRecording: permission(nativeStatus.permissions.screenRecording),
          accessibility: permission(nativeStatus.permissions.accessibility),
        },
        display: displayFromUnknown(nativeStatus.display),
        windows: windows.slice(0, 64),
      };
      return { sessions: [session.snapshot] };
    }
    return { sessions: Array.from(sessions.values()).map((session) => session.snapshot) };
  });

  const snapshot = Effect.fn("BackgroundWorkspaceService.snapshot")(function* (
    input: BackgroundWorkspaceSnapshotInput,
  ) {
    const session = yield* getSession(input.sessionId, "snapshot");
    if (session.snapshot.state === "stopped" || session.snapshot.state === "stopping") {
      return yield* failError("snapshot", "The workspace session is stopped.", input.sessionId);
    }
    const target = input.target ?? { _tag: "display" as const };
    if (target._tag === "browser") {
      const tabId = yield* requireBrowserTab(session, "snapshot", target.tabId);
      const browserSnapshot = yield* browserInvoke<unknown>(
        session,
        "snapshot",
        {
          pixelsRequired: input.includeImage === true,
        },
        tabId,
      );
      return {
        sessionId: input.sessionId,
        capturedAt: now(),
        accessibilityTree: null,
        browserSnapshot,
        diagnostics: [],
      } satisfies BackgroundWorkspaceInspection;
    }
    const window =
      target._tag === "window"
        ? session.snapshot.windows.find((candidate) => candidate.windowId === target.windowId)
        : session.snapshot.windows[0];
    if (target._tag === "window" && window === undefined) {
      return yield* failError(
        "snapshot",
        `Window ${target.windowId} is not owned by this workspace.`,
        input.sessionId,
      );
    }
    const image =
      input.includeImage === true
        ? (yield* session.native.capture(
            target._tag === "window" ? { windowId: target.windowId } : {},
          )).image
        : undefined;
    const accessibilityTree =
      window === undefined ? null : yield* session.native.axTree({ pid: window.pid });
    return {
      sessionId: input.sessionId,
      capturedAt: now(),
      accessibilityTree,
      ...(image === undefined ? {} : { image }),
      diagnostics: [],
    } satisfies BackgroundWorkspaceInspection;
  });

  const isAllowedApp = (
    session: SessionRecord,
    action: Extract<BackgroundWorkspaceActInput["action"], { _tag: "launchApp" }>,
  ) => {
    const target = action.bundleId ?? action.path ?? "";
    return session.allowedApps.includes(target);
  };

  const act = Effect.fn("BackgroundWorkspaceService.act")(function* (
    input: BackgroundWorkspaceActInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const session = yield* getSession(input.sessionId, "act");
        if (session.snapshot.state === "stopped" || session.snapshot.state === "stopping") {
          return yield* failError("act", "The workspace session is stopped.", input.sessionId);
        }
        if (session.snapshot.state === "paused" && input.action._tag !== "resume") {
          return yield* updateSession(session, (current) =>
            audit(current, {
              action: input.action._tag,
              status: "refused",
              detail: "The workspace is paused.",
            }),
          ).pipe(
            Effect.andThen(Effect.fail(error("act", "The workspace is paused.", input.sessionId))),
          );
        }
        const action = input.action;
        const record = (
          status: "succeeded" | "failed" | "refused",
          detail?: string,
          target?: string,
        ) =>
          updateSession(session, (current) =>
            audit(current, {
              action: action._tag,
              status,
              ...(detail === undefined ? {} : { detail }),
              ...(target === undefined ? {} : { target }),
            }),
          );
        const perform = Effect.gen(function* () {
          switch (action._tag) {
            case "pause":
              yield* updateSession(session, (current) => ({
                ...current,
                state: "paused",
                updatedAt: now(),
              }));
              break;
            case "resume":
              yield* updateSession(session, (current) => ({
                ...current,
                state: "running",
                updatedAt: now(),
              }));
              break;
            case "launchApp": {
              if (!isAllowedApp(session, action)) {
                return yield* failError(
                  "act",
                  "The application is not in this workspace session's allowlist.",
                  input.sessionId,
                );
              }
              const launched = yield* session.native.act({
                kind: "launchApp",
                ...(action.bundleId === undefined ? {} : { bundleId: action.bundleId }),
                ...(action.path === undefined ? {} : { path: action.path }),
              });
              const launch = launched as TessWorkspaceNative.NativeLaunchResult;
              session.ownedPids.add(launch.pid);
              const windows = launch.windows
                .map(windowFromUnknown)
                .filter((window) => window !== undefined);
              yield* updateSession(session, (current) => ({
                ...current,
                windows: [
                  ...current.windows.filter((window) => window.pid !== launch.pid),
                  ...windows,
                ].slice(0, 64),
                updatedAt: now(),
              }));
              break;
            }
            case "openUrl": {
              const existingTab = session.snapshot.browserTabs[0]?.tabId;
              if (existingTab !== undefined) {
                const navigated = yield* browserInvoke<PreviewAutomationStatus>(
                  session,
                  "navigate",
                  {
                    url: action.url,
                  },
                  existingTab,
                );
                yield* updateSession(session, (current) => ({
                  ...current,
                  browserTabs: current.browserTabs.map((tab, index) =>
                    index === 0 ? { ...tab, url: navigated.url, title: navigated.title } : tab,
                  ),
                  updatedAt: now(),
                }));
                break;
              }
              const opened = yield* browserInvoke<PreviewAutomationStatus>(session, "open", {
                url: action.url,
                open: false,
                reuseExistingTab: false,
              });
              if (opened.tabId !== null) {
                yield* updateSession(session, (current) => ({
                  ...current,
                  browserTabs: [
                    ...current.browserTabs.filter((tab) => tab.tabId !== opened.tabId),
                    { tabId: opened.tabId as PreviewTabId, url: opened.url, title: opened.title },
                  ].slice(0, 16),
                  updatedAt: now(),
                }));
              }
              break;
            }
            case "axPress":
            case "axSetValue":
            case "click":
            case "type":
            case "key":
            case "scroll": {
              if (!session.ownedPids.has(action.pid)) {
                return yield* failError(
                  "act",
                  `pid ${action.pid} is not owned by this workspace.`,
                  input.sessionId,
                );
              }
              yield* session.native.act({ kind: action._tag, ...action });
              break;
            }
            case "browserClick":
              yield* browserInvoke(
                session,
                "click",
                {
                  ...(action.locator === undefined ? {} : { locator: action.locator }),
                  ...(action.x === undefined ? {} : { x: action.x }),
                  ...(action.y === undefined ? {} : { y: action.y }),
                },
                yield* requireBrowserTab(session, "act", action.tabId),
              );
              break;
            case "browserType":
              yield* browserInvoke(
                session,
                "type",
                {
                  text: action.text,
                  ...(action.locator === undefined ? {} : { locator: action.locator }),
                  ...(action.clear === undefined ? {} : { clear: action.clear }),
                },
                yield* requireBrowserTab(session, "act", action.tabId),
              );
              break;
            case "browserPress":
              yield* browserInvoke(
                session,
                "press",
                {
                  key: action.key,
                  ...(action.modifiers === undefined ? {} : { modifiers: action.modifiers }),
                },
                yield* requireBrowserTab(session, "act", action.tabId),
              );
              break;
            case "browserScroll":
              yield* browserInvoke(
                session,
                "scroll",
                {
                  ...(action.locator === undefined ? {} : { locator: action.locator }),
                  ...(action.deltaX === undefined ? {} : { deltaX: action.deltaX }),
                  ...(action.deltaY === undefined ? {} : { deltaY: action.deltaY }),
                },
                yield* requireBrowserTab(session, "act", action.tabId),
              );
              break;
          }
        });
        return yield* perform.pipe(
          Effect.andThen(record("succeeded")),
          Effect.catchEager((failure) => {
            const message = failure instanceof Error ? failure.message : String(failure);
            const refused = message.includes("not owned") || message.includes("allowlist");
            return record(refused ? "refused" : "failed", message).pipe(
              Effect.andThen(
                Effect.fail(
                  isBackgroundWorkspaceError(failure)
                    ? failure
                    : error("act", message, input.sessionId),
                ),
              ),
            );
          }),
        );
      }),
    );
  });

  const stop = Effect.fn("BackgroundWorkspaceService.stop")(function* (
    input: BackgroundWorkspaceStopInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const session = yield* getSession(input.sessionId, "stop");
        if (session.snapshot.state === "stopped") return session.snapshot;
        session.snapshot = {
          ...session.snapshot,
          state: "stopping",
          updatedAt: now(),
        };
        if (input.panic === true) {
          yield* closeBrowserTabs(session).pipe(Effect.ignore, Effect.forkDetach);
        } else {
          yield* closeBrowserTabs(session);
        }
        yield* session.native.stop();
        const stopped = {
          ...session.snapshot,
          state: "stopped" as const,
          updatedAt: now(),
          stoppedReason: input.panic === true ? "Kill switch activated." : "Stopped.",
        };
        session.snapshot = audit(stopped, {
          action: input.panic === true ? "kill" : "stop",
          status: "succeeded",
        });
        sessions.delete(input.sessionId);
        yield* publish(session.snapshot);
        yield* PubSub.publish(events, { _tag: "removed", sessionId: input.sessionId });
        return session.snapshot;
      }),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      Array.from(sessions.values()),
      (session) =>
        closeBrowserTabs(session).pipe(
          Effect.ignore,
          Effect.andThen(session.native.stop()),
          Effect.ignore,
        ),
      { concurrency: "unbounded", discard: true },
    ),
  );

  return BackgroundWorkspaceService.of({
    start,
    status,
    snapshot,
    act,
    stop,
    events: Stream.fromPubSub(events),
  });
}).pipe(Effect.withSpan("BackgroundWorkspaceService.make"));

export const layer = Layer.effect(BackgroundWorkspaceService, make);
