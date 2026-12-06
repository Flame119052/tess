import { expect, it } from "@effect/vitest";
import { type ApplicationStoredEvent, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessProactiveService from "./TessProactiveService.ts";

const withProactive = <A, E>(
  proactiveEnabled: boolean,
  body: (
    service: TessProactiveService.TessProactiveService["Service"],
    live: TessLiveAwarenessService.TessLiveAwarenessService["Service"],
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const service = yield* TessProactiveService.TessProactiveService;
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    return yield* body(service, live);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TessProactiveService.layer.pipe(
          Layer.provide(TessLiveAwarenessService.layerState),
          Layer.provide(
            ServerSettings.layerTest({
              tessRuntime: {
                enabled: true,
                baseUrl: "https://api.test/v1",
                model: "test-model",
                proactiveEnabled,
                proactiveRateLimitMs: 60_000,
              },
            }),
          ),
        ),
        TessLiveAwarenessService.layerState,
      ).pipe(
        Layer.provideMerge(
          ServerSettings.layerTest({
            tessRuntime: {
              enabled: true,
              baseUrl: "https://api.test/v1",
              model: "test-model",
              proactiveEnabled,
              proactiveRateLimitMs: 60_000,
            },
          }),
        ),
      ),
    ),
    Effect.scoped,
  );

it.effect(
  "is off by configuration, suggests without acting, rate-limits, dismisses and restores",
  () =>
    withProactive(true, (service) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<unknown>();
        yield* Stream.runForEach(service.events, (event) => Queue.offer(events, event)).pipe(
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const first = yield* service.evaluate({ input: "the build is failing again" });
        expect(first.enabled).toBe(true);
        expect(first.suggestion?.text).toContain("Want me to check");
        const limited = yield* service.evaluate({ input: "the deployment failed" });
        expect(limited).toMatchObject({ rateLimited: true, suggestion: null });
        yield* TestClock.adjust("61 seconds");
        const duplicate = yield* service.evaluate({ input: "the build is failing again" });
        expect(duplicate.suggestion).toBeNull();
        const id = first.suggestion?.id;
        if (id === undefined) throw new Error("Expected a suggestion");
        const dismissed = yield* service.dismiss(id);
        expect(dismissed.dismissedAt).not.toBeNull();
        expect((yield* service.list()).suggestions).toEqual([]);
        expect((yield* service.list({ includeDismissed: true })).suggestions).toHaveLength(1);
        const restored = yield* service.restore(id);
        expect(restored.dismissedAt).toBeNull();
        expect((yield* service.list()).suggestions[0]?.id).toBe(id);
        expect(yield* Queue.take(events)).toMatchObject({ type: "suggestion_created" });
        expect(yield* Queue.take(events)).toMatchObject({ type: "suggestion_dismissed" });
        expect(yield* Queue.take(events)).toMatchObject({ type: "suggestion_restored" });
      }),
    ),
);

it.effect("uses live CI activity as a suggest-only proactive signal", () =>
  withProactive(true, (service, live) =>
    Effect.gen(function* () {
      yield* live.ingest({
        sequence: 1,
        commandId: null,
        event: {
          type: "thread.pull-request-link-updated",
          threadId: ThreadId.make("thread-live-ci"),
          occurredAt: DateTime.makeUnsafe(0),
          payload: { number: 12, snapshot: { checksState: "failing" } },
        },
      } as unknown as ApplicationStoredEvent);
      const result = yield* service.evaluate({ input: "anything new?" });
      expect(result.suggestion?.text).toBe(
        "I noticed the build may be failing. Want me to check what broke?",
      );
    }),
  ),
);

it.effect("does not create suggestions while proactive mode is off", () =>
  withProactive(false, (service) =>
    Effect.gen(function* () {
      expect(yield* service.evaluate({ input: "the build is failing" })).toEqual({
        enabled: false,
        rateLimited: false,
        suggestion: null,
      });
      expect((yield* service.list()).enabled).toBe(false);
    }),
  ),
);

it.effect("exports and imports suggestions without losing dismissal state", () =>
  withProactive(true, (service) =>
    Effect.gen(function* () {
      const created = yield* service.evaluate({ input: "the build is failing" });
      const id = created.suggestion?.id;
      if (id === undefined) throw new Error("Expected a suggestion");
      yield* service.dismiss(id);
      const exported = yield* service.exportState;
      yield* service.importState({ suggestions: [], lastCreatedMs: null, nextId: 0 });
      expect((yield* service.list({ includeDismissed: true })).suggestions).toEqual([]);
      yield* service.importState(exported);
      const restored = (yield* service.list({ includeDismissed: true })).suggestions;
      expect(restored).toHaveLength(1);
      expect(restored[0]?.id).toBe(id);
      expect(restored[0]?.dismissedAt).not.toBeNull();
      expect((yield* service.exportState).nextId).toBe(exported.nextId);
    }),
  ),
);
