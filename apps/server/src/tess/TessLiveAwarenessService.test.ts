import { expect, it } from "@effect/vitest";
import { type ApplicationStoredEvent, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { toPersistenceSqlError } from "../persistence/Errors.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";

const threadId = ThreadId.make("thread:live-test");
const projectId = ProjectId.make("project:live-test");
const occurredAt = DateTime.makeUnsafe(1_730_000_000_000);

const orchestrationEvent = (
  sequence: number,
  event: Record<string, unknown>,
): ApplicationStoredEvent =>
  ({
    sequence,
    commandId: null,
    event: {
      threadId,
      occurredAt,
      ...event,
    },
  }) as unknown as ApplicationStoredEvent;

const withLive = <A, E>(
  body: (
    service: TessLiveAwarenessService.TessLiveAwarenessService["Service"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    return yield* body(service);
  }).pipe(Effect.provide(TessLiveAwarenessService.layerState), Effect.scoped);

it.effect("builds a local live-activity stream from orchestration events", () =>
  withLive((live) =>
    Effect.gen(function* () {
      yield* live.ingest(
        orchestrationEvent(1, {
          type: "thread.created",
          payload: { projectId, title: "Tess runtime kernel" },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(2, {
          type: "thread.visit-recorded",
          payload: { lastVisitedAt: occurredAt, opens: 1 },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(3, {
          type: "run.created",
          payload: { id: "run-1", status: "running" },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(4, {
          type: "provider-turn.updated",
          payload: { id: "turn-1", status: "failed" },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(5, {
          type: "thread.pull-request-link-updated",
          payload: { number: 12, snapshot: { checksState: "failing" } },
        }),
      );

      const state = yield* live.state;
      expect(state.focusedThreadId).toBe(threadId);
      expect(state.focusedProjectId).toBe(projectId);
      expect(state.runningAgents).toBe(1);
      expect(state.items.map((item) => item.kind)).toEqual([
        "ci_failing",
        "turn_failed",
        "agent_started",
        "thread_focus",
        "thread_updated",
      ]);
      const summary = yield* live.contextSummary({ limit: 4 });
      expect(summary).toContain("Focused thread: Tess runtime kernel");
      expect(summary).toContain("CI is failing");

      const item = state.items[0];
      expect(item).toBeDefined();
      if (item === undefined) return;
      const dismissed = yield* live.dismiss(item.id);
      expect(dismissed.item?.dismissedAt).not.toBeNull();
      const hiddenSummary = yield* live.contextSummary({ limit: 4 });
      expect(hiddenSummary).not.toContain("CI is failing");
      const restored = yield* live.restore(item.id);
      expect(restored.item?.dismissedAt).toBeNull();

      const disabled = yield* live.setEnabled(false);
      expect(disabled.enabled).toBe(false);
      expect(yield* live.contextSummary()).toBe("");
      const enabled = yield* live.setEnabled(true);
      expect(enabled.enabled).toBe(true);
    }),
  ),
);

it.effect("exports and imports focus, running work, and activity items", () =>
  withLive((live) =>
    Effect.gen(function* () {
      yield* live.ingest(
        orchestrationEvent(1, {
          type: "thread.created",
          payload: { projectId, title: "Tess runtime kernel" },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(2, {
          type: "thread.visit-recorded",
          payload: { lastVisitedAt: occurredAt, opens: 1 },
        }),
      );
      yield* live.ingest(
        orchestrationEvent(3, {
          type: "run.created",
          payload: { id: "run-1", status: "running" },
        }),
      );
      const exported = yield* live.exportState;
      yield* live.importState({
        enabled: true,
        focusedThreadId: null,
        focusedProjectId: null,
        threads: [],
        projects: [],
        running: [],
        items: [],
      });
      expect(yield* live.state).toMatchObject({
        focusedThreadId: null,
        runningAgents: 0,
        items: [],
      });
      yield* live.importState(exported);
      const restored = yield* live.state;
      expect(restored.focusedThreadId).toBe(threadId);
      expect(restored.focusedProjectId).toBe(projectId);
      expect(restored.runningAgents).toBe(1);
      expect(restored.items.map((item) => item.kind)).toEqual([
        "agent_started",
        "thread_focus",
        "thread_updated",
      ]);
      expect(yield* live.contextSummary({ limit: 2 })).toContain(
        "Focused thread: Tess runtime kernel",
      );
    }),
  ),
);

it.effect(
  "parks its event subscriber until activation and starts at the latest sequence without replaying history",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const subscribedAfter = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const liveEvents = yield* Queue.unbounded<ApplicationStoredEvent>();
      const eventStore = {
        latestApplicationSequence: Effect.succeed(42_000),
        streamApplicationEvents: (options?: { readonly afterSequence?: number }) =>
          Stream.unwrap(
            Ref.update(subscribedAfter, (items) => [...items, options?.afterSequence]).pipe(
              Effect.as(Stream.fromQueue(liveEvents)),
            ),
          ),
      } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"];

      const layer = TessLiveAwarenessService.layer.pipe(
        Layer.provide(Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, eventStore)),
        Layer.provide(Layer.succeed(ServerActivation, Deferred.await(ready))),
      );

      yield* Effect.gen(function* () {
        const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
        yield* Effect.yieldNow;
        expect(yield* Ref.get(subscribedAfter)).toEqual([]);

        yield* Deferred.succeed(ready, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Ref.get(subscribedAfter)).toEqual([42_000]);

        yield* Queue.offer(
          liveEvents,
          orchestrationEvent(42_001, {
            type: "thread.created",
            payload: { projectId, title: "Post-ready live thread" },
          }),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect((yield* live.state).items.map((item) => item.kind)).toContain("thread_updated");
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);

it.effect("retries the event cursor instead of replaying history from zero", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const attempts = yield* Ref.make(0);
    const subscribedAfter = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
    const liveEvents = yield* Queue.unbounded<ApplicationStoredEvent>();
    const eventStore = {
      latestApplicationSequence: Ref.updateAndGet(attempts, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 1
            ? Effect.fail(toPersistenceSqlError("test.latestApplicationSequence")("database busy"))
            : Effect.succeed(42_000),
        ),
      ),
      streamApplicationEvents: (options?: { readonly afterSequence?: number }) =>
        Stream.unwrap(
          Ref.update(subscribedAfter, (items) => [...items, options?.afterSequence]).pipe(
            Effect.as(Stream.fromQueue(liveEvents)),
          ),
        ),
    } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"];

    const layer = TessLiveAwarenessService.layer.pipe(
      Layer.provide(Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, eventStore)),
      Layer.provide(Layer.succeed(ServerActivation, Deferred.await(ready))),
    );

    yield* Effect.gen(function* () {
      yield* TessLiveAwarenessService.TessLiveAwarenessService;
      yield* Deferred.succeed(ready, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      // The failed cursor read must not subscribe from zero and replay the whole log.
      expect(yield* Ref.get(subscribedAfter)).toEqual([]);

      yield* TestClock.adjust("1 minute");
      expect(yield* Ref.get(subscribedAfter)).toEqual([42_000]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);
