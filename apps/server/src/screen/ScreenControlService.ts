// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import {
  ScreenControlError,
  type ScreenControlActInput,
  type ScreenControlActResult,
  type ScreenControlAuditEntry,
  type ScreenControlEvent,
  type ScreenControlPermissionState,
  type ScreenControlSnapshot,
  type ScreenControlStartInput,
  type ScreenControlStatusInput,
  type ScreenControlStopInput,
  type ScreenControlWindow,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TessWorkspaceNative from "../workspace/background/TessWorkspaceNative.ts";

const MAX_AUDIT_ENTRIES = 80;

interface ActiveSession {
  readonly snapshot: ScreenControlSnapshot;
  readonly native: TessWorkspaceNative.TessWorkspaceNativeSession;
}

const permission = (value: unknown): ScreenControlPermissionState =>
  value === "granted" || value === "denied" || value === "not-determined" ? value : "unknown";

const record = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const numberValue = (value: unknown) => (typeof value === "number" ? value : 0);

const windowFromNative = (value: unknown): ScreenControlWindow | null => {
  const item = record(value);
  const frame = record(item.frame);
  const windowId = numberValue(item.windowId);
  const pid = numberValue(item.pid);
  if (windowId <= 0 || pid <= 0) return null;
  return {
    windowId,
    pid,
    appName: typeof item.appName === "string" ? item.appName : "",
    ...(typeof item.bundleId === "string" && item.bundleId.length > 0
      ? { bundleId: item.bundleId }
      : {}),
    title: typeof item.title === "string" ? item.title : "",
    frame: {
      x: numberValue(frame.x),
      y: numberValue(frame.y),
      width: numberValue(frame.width),
      height: numberValue(frame.height),
    },
  };
};

const normalizeApp = (value: string) => value.trim().toLowerCase();

export const dropStaleMacAppInfoCacheEntries = (
  cache: Map<number, { readonly appName: string; readonly bundleId: string | null }>,
  windows: ReadonlyArray<ScreenControlWindow>,
) => {
  const livePids = new Set(windows.map((window) => window.pid));
  for (const pid of cache.keys()) {
    if (!livePids.has(pid)) cache.delete(pid);
  }
};

const MAC_APP_INFO_SCRIPT = `
ObjC.import("AppKit");
function run(argv) {
  const pid = Number(argv[0]);
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (app.isNil()) return "{}";
  return JSON.stringify({
    bundleId: String(app.bundleIdentifier.js || ""),
    appName: String(app.localizedName.js || "")
  });
}`;

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const error = (operation: string, cause: unknown, sessionId?: string): ScreenControlError =>
  new ScreenControlError({
    operation,
    ...(sessionId === undefined ? {} : { sessionId }),
    reason: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

export class ScreenControlService extends Context.Service<
  ScreenControlService,
  {
    readonly start: (
      input: ScreenControlStartInput,
    ) => Effect.Effect<ScreenControlSnapshot, ScreenControlError>;
    readonly status: (
      input: ScreenControlStatusInput,
    ) => Effect.Effect<ScreenControlSnapshot | null, ScreenControlError>;
    readonly act: (
      input: ScreenControlActInput,
    ) => Effect.Effect<ScreenControlActResult, ScreenControlError>;
    readonly stop: (
      input: ScreenControlStopInput,
    ) => Effect.Effect<ScreenControlSnapshot | null, ScreenControlError>;
    readonly events: Stream.Stream<ScreenControlEvent>;
  }
>()("t3/screen/ScreenControlService") {}

const make = Effect.gen(function* () {
  const nativeService = yield* TessWorkspaceNative.TessWorkspaceNative;
  const settingsService = yield* Effect.serviceOption(ServerSettingsService);
  const platform = yield* HostProcess.Platform;
  const events = yield* PubSub.unbounded<ScreenControlEvent>();
  const activeRef = yield* Ref.make<ActiveSession | null>(null);
  const lock = yield* Semaphore.make(1);

  yield* Effect.addFinalizer(() =>
    Ref.get(activeRef).pipe(
      Effect.flatMap((active) =>
        active === null ? Effect.void : active.native.stop().pipe(Effect.ignore),
      ),
      Effect.andThen(PubSub.shutdown(events)),
    ),
  );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const publish = (event: ScreenControlEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);

  const setActive = (active: ActiveSession | null) =>
    Ref.set(activeRef, active).pipe(
      Effect.andThen(
        active === null ? Effect.void : publish({ type: "snapshot", snapshot: active.snapshot }),
      ),
    );

  const refreshSnapshot = (active: ActiveSession, patch: Partial<ScreenControlSnapshot> = {}) =>
    Effect.mapError(
      Effect.gen(function* () {
        const status = yield* active.native.status();
        const updatedAt = yield* nowIso;
        const windows = Array.isArray(status.windows)
          ? status.windows.map(windowFromNative).filter((item) => item !== null)
          : [];
        return {
          ...active.snapshot,
          ...patch,
          updatedAt,
          available: nativeService.available,
          permissions: {
            screenRecording: permission(status.permissions.screenRecording),
            accessibility: permission(status.permissions.accessibility),
          },
          windows,
        } satisfies ScreenControlSnapshot;
      }),
      (cause) => error("status", cause, active.snapshot.sessionId),
    );

  const appendAudit = (snapshot: ScreenControlSnapshot, entry: ScreenControlAuditEntry) => ({
    ...snapshot,
    updatedAt: entry.at,
    audit: [...snapshot.audit, entry].slice(-MAX_AUDIT_ENTRIES),
  });

  const macAppInfoCache = new Map<
    number,
    { readonly appName: string; readonly bundleId: string | null }
  >();

  const decodeMacAppInfo = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
  );
  const macAppInfoForPid = (pid: number) =>
    Effect.suspend(() => {
      if (platform !== "darwin") return Effect.succeed(null);
      const cached = macAppInfoCache.get(pid);
      if (cached !== undefined) return Effect.succeed(cached);
      return Effect.tryPromise({
        try: () =>
          execFile("/usr/bin/osascript", [
            "-l",
            "JavaScript",
            "-e",
            MAC_APP_INFO_SCRIPT,
            String(pid),
          ]),
        catch: () => null,
      }).pipe(
        Effect.flatMap((result) => decodeMacAppInfo(String(result.stdout).trim() || "{}")),
        Effect.map((parsed) => {
          const info = {
            appName: typeof parsed.appName === "string" ? parsed.appName : "",
            bundleId:
              typeof parsed.bundleId === "string" && parsed.bundleId.length > 0
                ? parsed.bundleId
                : null,
          };
          macAppInfoCache.set(pid, info);
          return info;
        }),
      );
    }).pipe(Effect.orElseSucceed(() => null));

  const blockedApps = () =>
    Option.match(settingsService, {
      onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
      onSome: (service) =>
        service.getSettings.pipe(
          Effect.map((settings) => settings.tessComputerUseBlockedApps),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
    });

  const targetAppForAction = Effect.fn("ScreenControlService.targetAppForAction")(function* (
    active: ActiveSession,
    action: ScreenControlActInput["action"],
  ) {
    let pid: number | null = null;
    if (action.kind === "capture") {
      if (action.windowId === undefined) return null;
      pid =
        active.snapshot.windows.find((window) => window.windowId === action.windowId)?.pid ?? null;
    } else if (action.kind !== "windows") {
      pid = action.pid;
    }
    if (pid === null) return { appName: "", bundleId: null };
    let snapshot = active.snapshot;
    if (!snapshot.windows.some((window) => window.pid === pid)) {
      snapshot = yield* refreshSnapshot(active).pipe(Effect.orElseSucceed(() => active.snapshot));
    }
    dropStaleMacAppInfoCacheEntries(macAppInfoCache, snapshot.windows);
    const window = snapshot.windows.find((candidate) => candidate.pid === pid);
    const nativeInfo = window?.bundleId
      ? { appName: window.appName, bundleId: window.bundleId }
      : yield* macAppInfoForPid(pid);
    return {
      appName: window?.appName || nativeInfo?.appName || "",
      bundleId: window?.bundleId ?? nativeInfo?.bundleId ?? null,
    };
  });

  const failIfBlocked = Effect.fn("ScreenControlService.failIfBlocked")(function* (
    active: ActiveSession,
    action: ScreenControlActInput["action"],
    sessionId: string,
  ) {
    if (action.kind === "windows") return;
    const blocked = yield* blockedApps();
    if (blocked.length === 0) return;
    const blockedKeys = new Set(blocked.map(normalizeApp));
    const blockedError = (displayName: string) =>
      new ScreenControlError({
        operation: "act",
        sessionId,
        reason: `Tess is not allowed to control ${displayName}.`,
      });

    if (action.kind === "capture" && action.windowId === undefined) {
      const snapshot = yield* refreshSnapshot(active).pipe(
        Effect.orElseSucceed(() => active.snapshot),
      );
      const blockedWindow = snapshot.windows.find((window) =>
        [window.appName, window.bundleId ?? ""].some(
          (value) => value.length > 0 && blockedKeys.has(normalizeApp(value)),
        ),
      );
      if (blockedWindow !== undefined) {
        return yield* blockedError(blockedWindow.appName || blockedWindow.bundleId || "that app");
      }
      return;
    }

    const target = yield* targetAppForAction(active, action);
    if (target === null) return;
    if (target.appName.trim().length === 0 && target.bundleId === null) {
      return yield* new ScreenControlError({
        operation: "act",
        sessionId,
        reason: "Tess couldn't tell which app this is, so she won't control it.",
      });
    }
    const targetKeys = new Set(
      [target.appName, target.bundleId ?? ""].map(normalizeApp).filter(Boolean),
    );
    const blockedMatch = blocked.find((app) => targetKeys.has(normalizeApp(app)));
    if (blockedMatch === undefined) return;
    const displayName = target.appName || target.bundleId || blockedMatch;
    return yield* blockedError(displayName);
  });

  const requireActive = (sessionId?: string) =>
    Ref.get(activeRef).pipe(
      Effect.filterOrFail(
        (active): active is ActiveSession =>
          active !== null && (sessionId === undefined || active.snapshot.sessionId === sessionId),
        () =>
          new ScreenControlError({
            operation: "session",
            ...(sessionId === undefined ? {} : { sessionId }),
            reason: "No matching screen-control session is active.",
          }),
      ),
    );

  const start = Effect.fn("ScreenControlService.start")(function* (input: ScreenControlStartInput) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* Ref.get(activeRef);
        if (existing !== null) return existing.snapshot;
        if (!nativeService.available) {
          return yield* new ScreenControlError({
            operation: "start",
            reason: "Real-screen control is unavailable because the macOS helper is unavailable.",
          });
        }
        const sessionId = `screen-${NodeCrypto.randomUUID()}`;
        const startedAt = yield* nowIso;
        const initial: ScreenControlSnapshot = {
          sessionId,
          state: "starting",
          createdAt: startedAt,
          updatedAt: startedAt,
          available: true,
          permissions: { screenRecording: "unknown", accessibility: "unknown" },
          windows: [],
          audit: [
            {
              at: startedAt,
              action: "start",
              ...(input.label === undefined ? {} : { detail: input.label }),
            },
          ],
          lastError: null,
        };
        const native = yield* nativeService
          .startRealScreen({ sessionId })
          .pipe(Effect.mapError((cause) => error("start", cause, sessionId)));
        const active: ActiveSession = { snapshot: initial, native };
        const snapshot = yield* refreshSnapshot(active, { state: "active" });
        const next = { ...active, snapshot };
        yield* setActive(next);
        return snapshot;
      }),
    );
  });

  const status = Effect.fn("ScreenControlService.status")(function* (
    input: ScreenControlStatusInput,
  ) {
    const active = yield* Ref.get(activeRef);
    if (
      active === null ||
      (input.sessionId !== undefined && active.snapshot.sessionId !== input.sessionId)
    ) {
      return null;
    }
    const snapshot = yield* refreshSnapshot(active);
    const next = { ...active, snapshot };
    yield* Ref.set(activeRef, next);
    yield* publish({ type: "snapshot", snapshot });
    return snapshot;
  });

  const act = Effect.fn("ScreenControlService.act")(function* (input: ScreenControlActInput) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const active = yield* requireActive(input.sessionId);
        if (active.snapshot.state !== "active") {
          return yield* new ScreenControlError({
            operation: "act",
            sessionId: input.sessionId,
            reason: `Cannot act while screen control is ${active.snapshot.state}.`,
          });
        }
        const action = input.action;
        yield* failIfBlocked(active, action, active.snapshot.sessionId);
        const result = yield* (() => {
          switch (action.kind) {
            case "capture":
              return active.native.capture(
                action.windowId === undefined ? {} : { windowId: action.windowId },
              );
            case "windows":
              return active.native.status();
            case "axTree":
              return active.native.axTree({ pid: action.pid });
            case "activate":
              return active.native.act({ kind: "activate", pid: action.pid });
            case "click":
              return active.native.act({
                kind: "click",
                pid: action.pid,
                x: action.x,
                y: action.y,
                ...(action.button === undefined ? {} : { button: action.button }),
              });
            case "type":
              return active.native.act({ kind: "type", pid: action.pid, text: action.text });
            case "key":
              return active.native.act({
                kind: "key",
                pid: action.pid,
                key: action.key,
                modifiers: action.modifiers ?? [],
              });
            case "scroll":
              return active.native.act({
                kind: "scroll",
                pid: action.pid,
                deltaX: action.deltaX ?? 0,
                deltaY: action.deltaY ?? 0,
              });
          }
        })().pipe(Effect.mapError((cause) => error("act", cause, input.sessionId)));
        const at = yield* nowIso;
        const point = action.kind === "click" ? { x: action.x, y: action.y } : {};
        yield* publish({
          type: "activity",
          sessionId: input.sessionId,
          action: action.kind,
          at,
          ...point,
        });
        const refreshed = yield* refreshSnapshot(active);
        const snapshot = appendAudit(refreshed, {
          at,
          action: action.kind,
          ...point,
        });
        yield* Ref.set(activeRef, { ...active, snapshot });
        yield* publish({ type: "snapshot", snapshot });
        return { snapshot, result } satisfies ScreenControlActResult;
      }),
    );
  });

  const stop = Effect.fn("ScreenControlService.stop")(function* (input: ScreenControlStopInput) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const active = yield* Ref.get(activeRef);
        if (
          active === null ||
          (input.sessionId !== undefined && active.snapshot.sessionId !== input.sessionId)
        ) {
          return null;
        }
        const stopping = {
          ...active.snapshot,
          state: "stopping" as const,
          updatedAt: yield* nowIso,
        };
        yield* Ref.set(activeRef, { ...active, snapshot: stopping });
        yield* publish({ type: "snapshot", snapshot: stopping });
        yield* active.native
          .stop()
          .pipe(Effect.mapError((cause) => error("stop", cause, active.snapshot.sessionId)));
        const stopped = {
          ...stopping,
          state: "stopped" as const,
          updatedAt: yield* nowIso,
          stopReason: input.reason ?? (input.panic === true ? "panic" : "stopped"),
        };
        yield* Ref.set(activeRef, null);
        yield* publish({ type: "snapshot", snapshot: stopped });
        return stopped;
      }),
    );
  });

  return ScreenControlService.of({
    start,
    status,
    act,
    stop,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(ScreenControlService, make);

export const layerWithNative = (
  nativeLayer: Layer.Layer<TessWorkspaceNative.TessWorkspaceNative>,
) => Layer.effect(ScreenControlService, make).pipe(Layer.provide(nativeLayer));
