import { assert, describe, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  CommandId,
  RunId,
  ThreadId,
  type HostPressure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as LoadGuard from "../loadGuard/LoadGuard.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollback from "./CheckpointRollbackService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessions from "./ProviderSessionManager.ts";
import * as ProviderTurnControl from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as RuntimeRequests from "./RuntimeRequestService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitles from "./ThreadTitleRegenerationService.ts";

const SEVERE_MEMORY: HostPressure = { ...CALM_HOST_PRESSURE, memory: "severe" };
const startEffect = (name: string) => ({
  id: `effect:load-guard-queue:${name}`,
  commandId: CommandId.make(`command:load-guard-queue:${name}`),
  threadId: ThreadId.make(`thread:load-guard-queue:${name}`),
  request: {
    type: "provider-turn.start" as const,
    runId: RunId.make(`run:load-guard-queue:${name}`),
  },
});
const first = startEffect("first");
const second = startEffect("second");

const makeHarness = (
  pressure: Ref.Ref<HostPressure>,
  started: string[],
  options: {
    readonly createdBy?: "user" | "agent";
    readonly loadGuard?: { readonly scope: "all" | "agentStarted" };
  } = {},
) => {
  const guard = LoadGuard.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostResources.HostResources, {
          read: Effect.never,
          pressure: Stream.empty,
          readPressure: Ref.get(pressure),
        }),
        ServerSettings.layerTest(options.loadGuard ? { loadGuard: options.loadGuard } : {}),
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("the guard must not spawn off macOS")),
        ),
      ),
    ),
  );
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(RunFinalization.RunFinalizationService)({}),
        Layer.mock(ProviderSessions.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderTurnControl.ProviderTurnControlServiceV2)({}),
        Layer.mock(CheckpointRollback.CheckpointRollbackServiceV2)({}),
        Layer.mock(RuntimeRequests.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitles.ThreadTitleRegenerationService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRun: (_thread, runId) =>
            Effect.succeed({ id: runId, status: "queued" } as OrchestrationV2Run),
          getMessagesById: () => Effect.succeed(new Map()),
          getThreadShell: () =>
            Effect.succeed(
              options.createdBy === undefined
                ? null
                : ({ createdBy: options.createdBy } as unknown as OrchestrationV2ThreadShell),
            ),
        }),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(),
        Layer.mock(ProviderTurnStart.ProviderTurnStartServiceV2)({
          start: (input) => Effect.sync(() => void started.push(input.runId)),
        }),
        guard,
      ),
    ),
  );
  const outbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
  return Layer.fresh(
    EffectWorker.layer.pipe(Layer.provideMerge(Layer.mergeAll(executor, outbox, guard))),
  );
};

describe("LoadGuardQueue", () => {
  it.effect(
    "a task that arrives under load waits, then starts by itself once the load drops",
    () => {
      const started: string[] = [];
      return Effect.gen(function* () {
        const pressure = yield* Ref.make<HostPressure>(CALM_HOST_PRESSURE);
        return yield* Effect.gen(function* () {
          const queue = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const guard = yield* LoadGuard.LoadGuard;

          yield* Ref.set(pressure, SEVERE_MEMORY);
          yield* TestClock.adjust("10 seconds");
          yield* queue.enqueue([first]);
          yield* worker.runOnce();

          assert.deepStrictEqual(started, []);
          const waiting = Option.getOrThrow(yield* queue.get(first.id));
          assert.strictEqual(waiting.status, "pending");
          assert.strictEqual(waiting.attemptCount, 0);
          assert.deepStrictEqual(
            (yield* guard.state).held.map((held) => held.runId),
            [first.request.runId],
          );

          yield* Ref.set(pressure, CALM_HOST_PRESSURE);
          yield* TestClock.adjust("10 seconds");
          yield* worker.runOnce();

          assert.deepStrictEqual(started, [first.request.runId]);
          assert.strictEqual(Option.getOrThrow(yield* queue.get(first.id)).status, "succeeded");
          assert.deepStrictEqual((yield* guard.state).held, []);
        }).pipe(Effect.provide(makeHarness(pressure, started)));
      });
    },
  );

  it.effect("queued tasks start oldest first, one per spacing, as the load stays low", () => {
    const started: string[] = [];
    return Effect.gen(function* () {
      const pressure = yield* Ref.make<HostPressure>(CALM_HOST_PRESSURE);
      return yield* Effect.gen(function* () {
        const queue = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* TestClock.adjust("10 seconds");
        yield* queue.enqueue([first]);
        yield* worker.runOnce();
        yield* TestClock.adjust("1 second");
        yield* queue.enqueue([second]);
        yield* worker.runOnce();
        assert.deepStrictEqual(started, []);

        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* TestClock.adjust("10 seconds");
        yield* worker.runOnce();
        yield* worker.runOnce();
        assert.deepStrictEqual(started, [first.request.runId]);

        yield* TestClock.adjust("50 seconds");
        yield* worker.runOnce();
        assert.deepStrictEqual(started, [first.request.runId, second.request.runId]);
      }).pipe(Effect.provide(makeHarness(pressure, started)));
    });
  });

  it.effect(
    "starts a turn the user started even while the machine is busy, when only agents wait",
    () => {
      const started: string[] = [];
      return Effect.gen(function* () {
        const pressure = yield* Ref.make<HostPressure>(SEVERE_MEMORY);
        return yield* Effect.gen(function* () {
          const queue = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const guard = yield* LoadGuard.LoadGuard;

          yield* TestClock.adjust("10 seconds");
          yield* queue.enqueue([first]);
          yield* worker.runOnce();

          assert.deepStrictEqual(started, [first.request.runId]);
          assert.deepStrictEqual((yield* guard.state).held, []);
        }).pipe(
          Effect.provide(
            makeHarness(pressure, started, {
              createdBy: "user",
              loadGuard: { scope: "agentStarted" },
            }),
          ),
        );
      });
    },
  );

  it.effect(
    "holds a turn an agent started while the machine is busy, when only agents wait",
    () => {
      const started: string[] = [];
      return Effect.gen(function* () {
        const pressure = yield* Ref.make<HostPressure>(SEVERE_MEMORY);
        return yield* Effect.gen(function* () {
          const queue = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const guard = yield* LoadGuard.LoadGuard;

          yield* TestClock.adjust("10 seconds");
          yield* queue.enqueue([first]);
          yield* worker.runOnce();

          assert.deepStrictEqual(started, []);
          assert.deepStrictEqual(
            (yield* guard.state).held.map((held) => held.runId),
            [first.request.runId],
          );

          yield* Ref.set(pressure, CALM_HOST_PRESSURE);
          yield* TestClock.adjust("10 seconds");
          yield* worker.runOnce();
          assert.deepStrictEqual(started, [first.request.runId]);
        }).pipe(
          Effect.provide(
            makeHarness(pressure, started, {
              createdBy: "agent",
              loadGuard: { scope: "agentStarted" },
            }),
          ),
        );
      });
    },
  );
});
