// oxlint-disable effecttsgo/node-builtin-import -- Native screen sessions need a unique ID before control starts.
import * as NodeCrypto from "node:crypto";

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
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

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
    title: typeof item.title === "string" ? item.title : "",
    frame: {
      x: numberValue(frame.x),
      y: numberValue(frame.y),
      width: numberValue(frame.width),
      height: numberValue(frame.height),
    },
  };
};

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
        yield* publish({
          type: "activity",
          sessionId: input.sessionId,
          action: action.kind,
          at,
        });
        const refreshed = yield* refreshSnapshot(active);
        const snapshot = appendAudit(refreshed, {
          at,
          action: action.kind,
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
