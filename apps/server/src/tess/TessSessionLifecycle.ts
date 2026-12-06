import {
  DEFAULT_TESS_END_PROMPT_GRACE_MS,
  DEFAULT_TESS_INACTIVITY_TIMEOUT_MS,
  DEFAULT_TESS_SESSION_ID,
  type TessRuntimeSessionEvent,
  type TessSessionEndAction,
  type TessSessionEndReason,
  type TessSessionState,
  type TessSessionStatus,
} from "@t3tools/contracts";
import {
  interpretTessSessionReply,
  requestPinsSessionOpen,
} from "@t3tools/shared/tessSessionReply";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

export interface TessSessionLifecycleConfig {
  readonly inactivityTimeoutMs: number;
  readonly endPromptGraceMs: number;
}

export const DEFAULT_TESS_SESSION_LIFECYCLE_CONFIG: TessSessionLifecycleConfig = {
  inactivityTimeoutMs: DEFAULT_TESS_INACTIVITY_TIMEOUT_MS,
  endPromptGraceMs: DEFAULT_TESS_END_PROMPT_GRACE_MS,
};

/** The question Tess asks, in the words the owner hears: "we've been quiet for 15 minutes". */
export function buildSessionEndPrompt(inactivityTimeoutMs: number): string {
  const minutes = Math.max(1, Math.round(inactivityTimeoutMs / 60_000));
  const quiet = minutes === 1 ? "1 minute" : `${minutes} minutes`;
  return `We've been quiet for ${quiet}. Alright if I end this session and start fresh next time?`;
}

/** What the runtime does when a session closes: archive it, rotate memory, and warm a fresh session. */
export interface TessSessionEndedOutcome {
  readonly sessionId: string;
  readonly reason: TessSessionEndReason;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly durationMs: number;
}

export type TessSessionEndedHandler = (outcome: TessSessionEndedOutcome) => Effect.Effect<void>;

export interface TessSessionRespondInput {
  readonly sessionId?: string | undefined;
  readonly action?: TessSessionEndAction | undefined;
  /** What the owner said, read with the same interpreter the voice client uses. */
  readonly utterance?: string | undefined;
}

export interface TessSessionRespondResult {
  readonly sessionId: string;
  /** Null when the answer named neither keeping nor ending. */
  readonly action: TessSessionEndAction | null;
  readonly state: TessSessionState;
  readonly ended: boolean;
  readonly maintainSession: boolean;
  readonly reason: TessSessionEndReason | null;
}

export class TessSessionLifecycle extends Context.Service<
  TessSessionLifecycle,
  {
    /** The current window for a session: state, idle time, and any open end prompt. */
    readonly status: (sessionId?: string) => Effect.Effect<TessSessionStatus>;
    readonly minimumIdleMs: Effect.Effect<number>;
    /** A turn, a spoken word, anything that proves the owner is still here. */
    readonly noteActivity: (sessionId?: string) => Effect.Effect<TessSessionStatus>;
    /** "keep this session open" pins the session: no prompt, no inactivity end. */
    readonly setMaintainSession: (input: {
      readonly sessionId?: string | undefined;
      readonly maintainSession: boolean;
    }) => Effect.Effect<TessSessionStatus>;
    /** Answers an open end prompt, by action or by what was said. */
    readonly respond: (input: TessSessionRespondInput) => Effect.Effect<TessSessionRespondResult>;
    /** Closes a session now, without waiting for the prompt. */
    readonly endSession: (input: {
      readonly sessionId?: string | undefined;
      readonly reason: TessSessionEndReason;
    }) => Effect.Effect<TessSessionRespondResult>;
    /** Publishes each `session_end_prompt` and `session_ended`; subscribe before forking. */
    readonly events: Stream.Stream<TessRuntimeSessionEvent>;
    /** The runtime's cleanup hook, run inside the close before it is reported. */
    readonly registerEndedHandler: (handler: TessSessionEndedHandler) => Effect.Effect<void>;
  }
>()("t3/tess/TessSessionLifecycle") {}

interface SessionRecord {
  readonly sessionId: string;
  /** When the current conversation began; activity after a close starts a new value. */
  readonly startedAtMs: number;
  readonly lastActivityMs: number;
  readonly maintainSession: boolean;
  readonly state: TessSessionState;
  readonly promptExpiresAtMs: number | null;
  /** Bumped whenever the window changes, so a stale timer cannot act on the new window. */
  readonly generation: number;
}

const make = Effect.fn("TessSessionLifecycle.make")(function* (
  readConfig: Effect.Effect<TessSessionLifecycleConfig>,
) {
  const clock = yield* Clock.Clock;
  // Timers belong to the service, not to whichever turn armed them, so a turn ending cannot
  // take the idle countdown with it.
  const serviceScope = yield* Effect.scope;
  const sessionsRef = yield* Ref.make<ReadonlyMap<string, SessionRecord>>(new Map());
  const timersRef = yield* Ref.make<ReadonlyMap<string, Effect.Effect<void>>>(new Map());
  const endedHandlerRef = yield* Ref.make<TessSessionEndedHandler>(() => Effect.void);
  const changes = yield* PubSub.unbounded<TessRuntimeSessionEvent>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));

  const nowMs = () => clock.currentTimeMillisUnsafe();
  const startedAtMs = nowMs();
  const minimumIdleMs = Effect.gen(function* () {
    const sessions = yield* Ref.get(sessionsRef);
    const active = [...sessions.values()].filter((session) => session.state !== "ended");
    const lastActivityMs =
      active.length === 0
        ? startedAtMs
        : Math.max(...active.map((session) => session.lastActivityMs));
    return Math.max(0, nowMs() - lastActivityMs);
  });

  const put = (current: ReadonlyMap<string, SessionRecord>, record: SessionRecord) =>
    new Map(current).set(record.sessionId, record);

  const defaultRecord = (sessionId: string, now: number): SessionRecord => ({
    sessionId,
    startedAtMs: now,
    lastActivityMs: now,
    maintainSession: false,
    state: "active",
    promptExpiresAtMs: null,
    generation: 0,
  });

  /** Drops a pending timer without interrupting anything, for a timer interrupting itself. */
  const forgetTimer = (sessionId: string) =>
    Ref.update(timersRef, (current) => {
      if (!current.has(sessionId)) return current;
      const next = new Map(current);
      next.delete(sessionId);
      return next;
    });

  const cancelTimer = (sessionId: string) =>
    Ref.modify(timersRef, (current) => {
      const interrupt = current.get(sessionId);
      if (interrupt === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(sessionId);
      return [interrupt, next] as const;
    }).pipe(Effect.flatMap((interrupt) => interrupt ?? Effect.void));

  const status = Effect.fn("TessSessionLifecycle.status")(function* (
    sessionId: string = DEFAULT_TESS_SESSION_ID,
  ) {
    const config = yield* readConfig;
    const record = (yield* Ref.get(sessionsRef)).get(sessionId);
    return {
      sessionId,
      state: record?.state ?? "active",
      maintainSession: record?.maintainSession ?? false,
      idleMs: record === undefined ? 0 : Math.max(0, nowMs() - record.lastActivityMs),
      inactivityTimeoutMs: config.inactivityTimeoutMs,
      endPromptGraceMs: config.endPromptGraceMs,
      promptExpiresAt:
        record?.promptExpiresAtMs == null
          ? null
          : DateTime.formatIso(DateTime.makeUnsafe(record.promptExpiresAtMs)),
    } satisfies TessSessionStatus;
  });

  /** Closes a session, runs the runtime's archive and rotation cleanup, then publishes the event. */
  const endRecord = Effect.fn("TessSessionLifecycle.endRecord")(function* (input: {
    readonly sessionId: string;
    readonly reason: TessSessionEndReason;
    readonly generation?: number | undefined;
  }) {
    const ended = yield* Ref.modify(sessionsRef, (current) => {
      const record = current.get(input.sessionId);
      if (record === undefined || record.state === "ended") return [undefined, current] as const;
      if (input.generation !== undefined && record.generation !== input.generation) {
        return [undefined, current] as const;
      }
      const endedAt = nowMs();
      const next: SessionRecord = {
        ...record,
        state: "ended",
        promptExpiresAtMs: null,
        lastActivityMs: endedAt,
        generation: record.generation + 1,
      };
      return [{ record, endedAt }, put(current, next)] as const;
    });
    if (ended === undefined) return false;
    yield* cancelTimer(input.sessionId);
    const handler = yield* Ref.get(endedHandlerRef);
    yield* handler({
      sessionId: input.sessionId,
      reason: input.reason,
      startedAtMs: ended.record.startedAtMs,
      endedAtMs: ended.endedAt,
      durationMs: Math.max(0, ended.endedAt - ended.record.startedAtMs),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Tess session close handler failed.", {
          cause,
          sessionId: input.sessionId,
        }),
      ),
    );
    yield* PubSub.publish(changes, {
      type: "session_ended",
      sessionId: input.sessionId,
      reason: input.reason,
    });
    return true;
  });

  /**
   * Watches one window: counts down, asks to end, then ends if the grace window passes with no
   * answer. Its generation guards every step, so any activity makes it stop silently.
   */
  const watchIdle = Effect.fn("TessSessionLifecycle.watchIdle")(function* (
    sessionId: string,
    generation: number,
    config: TessSessionLifecycleConfig,
  ) {
    yield* Effect.sleep(Duration.millis(Math.max(0, config.inactivityTimeoutMs)));
    const prompt = yield* Ref.modify(sessionsRef, (current) => {
      const record = current.get(sessionId);
      if (
        record === undefined ||
        record.generation !== generation ||
        record.state !== "active" ||
        record.maintainSession
      ) {
        return [undefined, current] as const;
      }
      const expiresAtMs = nowMs() + config.endPromptGraceMs;
      const next: SessionRecord = {
        ...record,
        state: "awaiting_end_decision",
        promptExpiresAtMs: expiresAtMs,
        generation: record.generation + 1,
      };
      return [{ generation: next.generation, expiresAtMs }, put(current, next)] as const;
    });
    if (prompt === undefined) return;

    yield* PubSub.publish(changes, {
      type: "session_end_prompt",
      sessionId,
      prompt: buildSessionEndPrompt(config.inactivityTimeoutMs),
      inactivityTimeoutMs: config.inactivityTimeoutMs,
      endPromptGraceMs: config.endPromptGraceMs,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(prompt.expiresAtMs)),
    });
    yield* Effect.sleep(Duration.millis(Math.max(0, config.endPromptGraceMs)));
    // This fiber owns the timer entry: clearing it must not interrupt the cleanup below.
    yield* forgetTimer(sessionId);
    yield* endRecord({ sessionId, reason: "grace_expired", generation: prompt.generation });
  });

  const arm = Effect.fn("TessSessionLifecycle.arm")(function* (
    sessionId: string,
    generation: number,
    config: TessSessionLifecycleConfig,
  ) {
    yield* cancelTimer(sessionId);
    const record = (yield* Ref.get(sessionsRef)).get(sessionId);
    if (record === undefined || record.maintainSession || record.state !== "active") return;
    const fiber = yield* watchIdle(sessionId, generation, config).pipe(Effect.forkIn(serviceScope));
    yield* Ref.update(timersRef, (current) =>
      new Map(current).set(sessionId, Fiber.interrupt(fiber)),
    );
  });

  /** A new window for a session, from now; `state` and the pin are the caller's decision. */
  const openWindow = (
    sessionId: string,
    now: number,
    patch: (existing: SessionRecord) => SessionRecord,
  ) =>
    Ref.modify(sessionsRef, (current) => {
      const existing = current.get(sessionId) ?? defaultRecord(sessionId, now);
      const next = patch(existing);
      return [next, put(current, next)] as const;
    });

  const noteActivity = Effect.fn("TessSessionLifecycle.noteActivity")(function* (
    sessionId: string = DEFAULT_TESS_SESSION_ID,
  ) {
    const config = yield* readConfig;
    yield* cancelTimer(sessionId);
    const now = nowMs();
    const record = yield* openWindow(sessionId, now, (existing) => ({
      ...existing,
      // A turn after a close opens a fresh conversation window.
      startedAtMs: existing.state === "ended" ? now : existing.startedAtMs,
      lastActivityMs: now,
      state: "active",
      promptExpiresAtMs: null,
      generation: existing.generation + 1,
    }));
    yield* arm(sessionId, record.generation, config);
    return yield* status(sessionId);
  });

  const setMaintainSession = Effect.fn("TessSessionLifecycle.setMaintainSession")(
    function* (input: {
      readonly sessionId?: string | undefined;
      readonly maintainSession: boolean;
    }) {
      const sessionId = input.sessionId ?? DEFAULT_TESS_SESSION_ID;
      const config = yield* readConfig;
      yield* cancelTimer(sessionId);
      const now = nowMs();
      const record = yield* openWindow(sessionId, now, (existing) => ({
        ...existing,
        startedAtMs: existing.state === "ended" ? now : existing.startedAtMs,
        lastActivityMs: now,
        maintainSession: input.maintainSession,
        // Pinning answers the prompt; unpinning re-opens the window from now.
        state: "active",
        promptExpiresAtMs: null,
        generation: existing.generation + 1,
      }));
      // A pinned session gets no timer, which is what makes it outlast every idle window.
      yield* arm(sessionId, record.generation, config);
      return yield* status(sessionId);
    },
  );

  const respond = Effect.fn("TessSessionLifecycle.respond")(function* (
    input: TessSessionRespondInput,
  ) {
    const sessionId = input.sessionId ?? DEFAULT_TESS_SESSION_ID;
    const config = yield* readConfig;
    const said = input.utterance?.trim() ?? "";
    const action = input.action ?? (said.length > 0 ? interpretTessSessionReply(said) : null);
    const current = (yield* Ref.get(sessionsRef)).get(sessionId);
    if (action === null) {
      return {
        sessionId,
        action: null,
        state: current?.state ?? "active",
        ended: false,
        maintainSession: current?.maintainSession ?? false,
        reason: null,
      } satisfies TessSessionRespondResult;
    }
    if (action === "end") {
      const endedNow = yield* endRecord({ sessionId, reason: "user" });
      const after = (yield* Ref.get(sessionsRef)).get(sessionId);
      return {
        sessionId,
        action,
        state: after?.state ?? "ended",
        ended: endedNow,
        maintainSession: after?.maintainSession ?? false,
        reason: "user",
      } satisfies TessSessionRespondResult;
    }

    yield* cancelTimer(sessionId);
    // "keep this session open" pins it; a plain "keep" buys the next idle window.
    const pin = said.length > 0 && requestPinsSessionOpen(said);
    const now = nowMs();
    const record = yield* openWindow(sessionId, now, (existing) => ({
      ...existing,
      startedAtMs: existing.state === "ended" ? now : existing.startedAtMs,
      lastActivityMs: now,
      maintainSession: existing.maintainSession || pin,
      state: "active",
      promptExpiresAtMs: null,
      generation: existing.generation + 1,
    }));
    yield* arm(sessionId, record.generation, config);
    return {
      sessionId,
      action,
      state: "active",
      ended: false,
      maintainSession: record.maintainSession,
      reason: null,
    } satisfies TessSessionRespondResult;
  });

  const endSession = Effect.fn("TessSessionLifecycle.endSession")(function* (input: {
    readonly sessionId?: string | undefined;
    readonly reason: TessSessionEndReason;
  }) {
    const sessionId = input.sessionId ?? DEFAULT_TESS_SESSION_ID;
    const endedNow = yield* endRecord({ sessionId, reason: input.reason });
    const after = (yield* Ref.get(sessionsRef)).get(sessionId);
    return {
      sessionId,
      action: endedNow ? ("end" as const) : null,
      state: after?.state ?? "ended",
      ended: endedNow,
      maintainSession: after?.maintainSession ?? false,
      reason: endedNow ? input.reason : null,
    } satisfies TessSessionRespondResult;
  });

  const registerEndedHandler = Effect.fn("TessSessionLifecycle.registerEndedHandler")(function* (
    handler: TessSessionEndedHandler,
  ) {
    yield* Ref.set(endedHandlerRef, handler);
  });

  return TessSessionLifecycle.of({
    status,
    minimumIdleMs,
    noteActivity,
    setMaintainSession,
    respond,
    endSession,
    get events() {
      return Stream.fromPubSub(changes);
    },
    registerEndedHandler,
  });
});

/** The lifecycle over an injected config source, for tests that drive a fake clock. */
export const layerWithConfig = (readConfig: Effect.Effect<TessSessionLifecycleConfig>) =>
  Layer.effect(TessSessionLifecycle, make(readConfig));

/** The lifecycle over server settings, so a settings change moves the idle window. */
export const layer = Layer.effect(
  TessSessionLifecycle,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const readConfig = settings.getSettings.pipe(
      Effect.map((current) => {
        const effective = resolveTessEnvironmentSettings(current);
        return {
          inactivityTimeoutMs: effective.tessRuntime.inactivityTimeoutMs,
          endPromptGraceMs: effective.tessRuntime.endPromptGraceMs,
        };
      }),
      Effect.orElseSucceed(() => DEFAULT_TESS_SESSION_LIFECYCLE_CONFIG),
    );
    return yield* make(readConfig);
  }),
);
