import { describe, expect, it } from "@effect/vitest";
import type { TessRuntimeSessionEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";

const FIFTEEN_MINUTES = 900_000;
const GRACE = 25_000;

const config = {
  inactivityTimeoutMs: FIFTEEN_MINUTES,
  endPromptGraceMs: GRACE,
};

interface Fixture {
  readonly lifecycle: TessSessionLifecycle.TessSessionLifecycle["Service"];
  readonly events: Queue.Queue<TessRuntimeSessionEvent>;
  readonly ended: ReadonlyArray<TessSessionLifecycle.TessSessionEndedOutcome>;
}

/** The lifecycle over a fixed config, with its events drained into a queue the test can read. */
const withLifecycle = <A, E>(
  body: (fixture: Fixture) => Effect.Effect<A, E>,
  options?: { readonly config?: typeof config },
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const lifecycle = yield* TessSessionLifecycle.TessSessionLifecycle;
    const events = yield* Queue.unbounded<TessRuntimeSessionEvent>();
    const ended: TessSessionLifecycle.TessSessionEndedOutcome[] = [];
    yield* lifecycle.registerEndedHandler((outcome) =>
      Effect.sync(() => {
        ended.push(outcome);
      }),
    );
    // Subscribed before anything acts, so no event can be missed.
    yield* Stream.runForEach(lifecycle.events, (event) => Queue.offer(events, event)).pipe(
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return yield* body({ lifecycle, events, ended });
  }).pipe(
    Effect.scoped,
    Effect.provide(TessSessionLifecycle.layerWithConfig(Effect.succeed(options?.config ?? config))),
  );

describe("TessSessionLifecycle", () => {
  it.effect("reports the least idle active session and startup idle time", () =>
    withLifecycle(({ lifecycle }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        expect(yield* lifecycle.minimumIdleMs).toBe(120_000);
        yield* lifecycle.noteActivity("other");
        yield* TestClock.adjust("1 minute");
        yield* lifecycle.noteActivity("default");
        expect(yield* lifecycle.minimumIdleMs).toBe(0);
        yield* TestClock.adjust("1 minute");
        expect(yield* lifecycle.minimumIdleMs).toBe(60_000);
      }),
    ),
  );
  it.effect("asks to end after fifteen quiet minutes, then ends when the grace window passes", () =>
    Effect.gen(function* () {
      const lifecycle = yield* TessSessionLifecycle.TessSessionLifecycle;
      const events = yield* Queue.unbounded<TessRuntimeSessionEvent>();
      yield* Stream.runForEach(lifecycle.events, (event) => Queue.offer(events, event)).pipe(
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      const started = yield* lifecycle.noteActivity();
      expect(started).toMatchObject({
        state: "active",
        maintainSession: false,
        idleMs: 0,
        inactivityTimeoutMs: FIFTEEN_MINUTES,
        endPromptGraceMs: GRACE,
        promptExpiresAt: null,
      });

      // Fourteen quiet minutes are not enough.
      yield* TestClock.adjust("14 minutes");
      expect(yield* Queue.size(events)).toBe(0);

      yield* TestClock.adjust("1 minute");
      const prompt = yield* Queue.take(events);
      expect(prompt).toEqual({
        type: "session_end_prompt",
        sessionId: "default",
        prompt:
          "We've been quiet for 15 minutes. Alright if I end this session and start fresh next time?",
        inactivityTimeoutMs: FIFTEEN_MINUTES,
        endPromptGraceMs: GRACE,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(15 * 60_000 + GRACE)),
      });
      expect(yield* lifecycle.status()).toMatchObject({
        state: "awaiting_end_decision",
        promptExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(15 * 60_000 + GRACE)),
      });

      // No answer: the grace window closes it on its own.
      yield* TestClock.adjust("25 seconds");
      expect(yield* Queue.take(events)).toEqual({
        type: "session_ended",
        sessionId: "default",
        reason: "grace_expired",
      });
      const closed = yield* lifecycle.status();
      expect(closed.state).toBe("ended");
      expect(closed.promptExpiresAt).toBeNull();
    }).pipe(
      Effect.scoped,
      Effect.provide(TessSessionLifecycle.layerWithConfig(Effect.succeed(config))),
    ),
  );

  it.effect("a pinned session never prompts and never idles out", () =>
    withLifecycle(({ lifecycle, events }) =>
      Effect.gen(function* () {
        const pinned = yield* lifecycle.setMaintainSession({ maintainSession: true });
        expect(pinned).toMatchObject({ maintainSession: true, state: "active" });

        yield* TestClock.adjust("90 minutes");
        expect(yield* Queue.size(events)).toBe(0);
        expect(yield* lifecycle.status()).toMatchObject({
          maintainSession: true,
          state: "active",
          promptExpiresAt: null,
        });

        // Unpinning starts the window again rather than ending the session.
        const released = yield* lifecycle.setMaintainSession({ maintainSession: false });
        expect(released).toMatchObject({ maintainSession: false, state: "active" });
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.take(events)).toMatchObject({ type: "session_end_prompt" });
      }),
    ),
  );

  it.effect('"keep" holds the session and re-opens the idle window', () =>
    withLifecycle(({ lifecycle, events, ended }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity();
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.take(events)).toMatchObject({ type: "session_end_prompt" });

        const kept = yield* lifecycle.respond({ action: "keep" });
        expect(kept).toEqual({
          sessionId: "default",
          action: "keep",
          state: "active",
          ended: false,
          maintainSession: false,
          reason: null,
        });

        // Nothing closes during the grace window after a keep.
        yield* TestClock.adjust("25 seconds");
        expect(yield* Queue.size(events)).toBe(0);
        expect(yield* lifecycle.status()).toMatchObject({ state: "active", promptExpiresAt: null });
        expect(ended).toEqual([]);

        // The next window counts from the keep.
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.take(events)).toMatchObject({ type: "session_end_prompt" });
      }),
    ),
  );

  it.effect('"end" closes the session at once and records the close', () =>
    withLifecycle(({ lifecycle, events, ended }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity();
        yield* TestClock.adjust("15 minutes");
        yield* Queue.take(events);

        const closed = yield* lifecycle.respond({ action: "end" });
        expect(closed).toEqual({
          sessionId: "default",
          action: "end",
          state: "ended",
          ended: true,
          maintainSession: false,
          reason: "user",
        });
        expect(yield* Queue.take(events)).toEqual({
          type: "session_ended",
          sessionId: "default",
          reason: "user",
        });
        expect(ended).toHaveLength(1);
        expect(ended[0]).toMatchObject({ sessionId: "default", reason: "user" });
        expect(ended[0]!.endedAtMs - ended[0]!.startedAtMs).toBe(15 * 60_000);
      }),
    ),
  );

  it.effect('a spoken "keep this session open" pins it, and "wrap up when idle" ends it', () =>
    withLifecycle(({ lifecycle, events }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity();
        yield* TestClock.adjust("15 minutes");
        yield* Queue.take(events);

        const pinned = yield* lifecycle.respond({ utterance: "Yes, keep this session open." });
        expect(pinned).toMatchObject({ action: "keep", maintainSession: true, ended: false });
        yield* TestClock.adjust("60 minutes");
        expect(yield* Queue.size(events)).toBe(0);

        // Unpinned through the API, the window opens again and the prompt comes back.
        yield* lifecycle.setMaintainSession({ maintainSession: false });
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.take(events)).toMatchObject({ type: "session_end_prompt" });

        const closed = yield* lifecycle.respond({ utterance: "You can wrap up when idle." });
        expect(closed).toMatchObject({ action: "end", ended: true, state: "ended" });
        expect(yield* Queue.take(events)).toMatchObject({
          type: "session_ended",
          reason: "user",
        });
      }),
    ),
  );

  it.effect("a word during the grace window keeps the session open", () =>
    withLifecycle(({ lifecycle, events, ended }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity();
        yield* TestClock.adjust("15 minutes");
        yield* Queue.take(events);

        yield* TestClock.adjust("20 seconds");
        yield* lifecycle.noteActivity();
        yield* TestClock.adjust("30 seconds");
        expect(yield* Queue.size(events)).toBe(0);
        expect(ended).toEqual([]);
        expect(yield* lifecycle.status()).toMatchObject({ state: "active" });
      }),
    ),
  );

  it.effect("an answer it cannot read changes nothing", () =>
    withLifecycle(({ lifecycle }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity();
        const answer = yield* lifecycle.respond({ utterance: "What's the weather like?" });
        expect(answer).toEqual({
          sessionId: "default",
          action: null,
          state: "active",
          ended: false,
          maintainSession: false,
          reason: null,
        });
      }),
    ),
  );

  it.effect("a session named by the client keeps its own window", () =>
    withLifecycle(({ lifecycle, events }) =>
      Effect.gen(function* () {
        yield* lifecycle.noteActivity("phone");
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.take(events)).toMatchObject({
          type: "session_end_prompt",
          sessionId: "phone",
        });
        expect(yield* lifecycle.status("default")).toMatchObject({ state: "active", idleMs: 0 });
        const closed = yield* lifecycle.respond({ sessionId: "phone", action: "end" });
        expect(closed).toMatchObject({ sessionId: "phone", ended: true });
      }),
    ),
  );
});

describe("TessSessionLifecycle defaults", () => {
  it("speaks fifteen minutes and gives the owner 25 seconds to answer", () => {
    expect(TessSessionLifecycle.DEFAULT_TESS_SESSION_LIFECYCLE_CONFIG).toEqual({
      inactivityTimeoutMs: 900_000,
      endPromptGraceMs: 25_000,
    });
    expect(TessSessionLifecycle.buildSessionEndPrompt(900_000)).toBe(
      "We've been quiet for 15 minutes. Alright if I end this session and start fresh next time?",
    );
    expect(TessSessionLifecycle.buildSessionEndPrompt(60_000)).toBe(
      "We've been quiet for 1 minute. Alright if I end this session and start fresh next time?",
    );
  });
});
