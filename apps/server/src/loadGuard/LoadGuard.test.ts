import { assert, describe, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  RunId,
  ThreadId,
  type HostPressure,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { RunningHelpers } from "./RunningHelpers.ts";
import * as LoadGuard from "./LoadGuard.ts";

const SEVERE_MEMORY: HostPressure = { ...CALM_HOST_PRESSURE, memory: "severe" };
const SEVERE_CPU: HostPressure = { ...CALM_HOST_PRESSURE, cpu: "severe" };
const first = { threadId: ThreadId.make("thread:first"), runId: RunId.make("run:first") };
const second = { threadId: ThreadId.make("thread:second"), runId: RunId.make("run:second") };
const third = { threadId: ThreadId.make("thread:third"), runId: RunId.make("run:third") };
const helper = (name: string) => ThreadId.make(`thread:helper-${name}`);

interface LoadSample {
  readonly loadPerCpu: number | null;
  readonly cpuIdle: number | null;
}

const withGuard = <A, E>(
  settings: DeepPartial<ServerSettingsValue>,
  use: (
    pressure: Ref.Ref<HostPressure>,
    guard: LoadGuard.LoadGuardService,
    loadSample: Ref.Ref<LoadSample>,
    failReads: Ref.Ref<boolean>,
    memoryFreeShare: Ref.Ref<number | null>,
    diskFreeBytes: Ref.Ref<number | null>,
    /** Helper threads whose runs read as starting or running. */
    runningHelpers: Ref.Ref<ReadonlyArray<ThreadId>>,
    /** Free/total memory (GB) and idle cores the guard samples for its reserve check. */
    memoryGb: Ref.Ref<{
      readonly availableGb: number;
      readonly totalGb: number;
      readonly cpuFreeCores: number | null;
    } | null>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const pressure = yield* Ref.make<HostPressure>(CALM_HOST_PRESSURE);
    const loadSample = yield* Ref.make<LoadSample>({ loadPerCpu: 0, cpuIdle: 1 });
    const failReads = yield* Ref.make(false);
    const memoryFreeShare = yield* Ref.make<number | null>(0.8);
    const diskFreeBytes = yield* Ref.make<number | null>(100 * 1024 ** 3);
    const runningHelpers = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const memoryGb = yield* Ref.make<{
      readonly availableGb: number;
      readonly totalGb: number;
      readonly cpuFreeCores: number | null;
    } | null>({ availableGb: 64, totalGb: 64, cpuFreeCores: 8 });
    const layer = LoadGuard.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RunningHelpers, {
            count: (excluded) =>
              Ref.get(runningHelpers).pipe(
                Effect.map((threads) => threads.filter((id) => !excluded.includes(id)).length),
              ),
          }),
          Layer.succeed(HostResources.HostResources, {
            read: Effect.never,
            pressure: Stream.empty,
            readPressure: Effect.gen(function* () {
              if (yield* Ref.get(failReads)) return yield* Effect.die("pressure read failed");
              return yield* Ref.get(pressure);
            }),
            readLoadSample: Ref.get(loadSample),
            readMemoryFreeShare: Ref.get(memoryFreeShare),
            readMemoryGb: Ref.get(memoryGb),
            readDiskFreeBytes: Ref.get(diskFreeBytes),
          }),
          ServerSettings.layerTest(settings),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("the guard must not spawn off macOS")),
          ),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const guard = yield* LoadGuard.LoadGuard;
      return yield* use(
        pressure,
        guard,
        loadSample,
        failReads,
        memoryFreeShare,
        diskFreeBytes,
        runningHelpers,
        memoryGb,
      );
    }).pipe(Effect.provide(layer));
  });

const resample = TestClock.adjust("10 seconds");

describe("LoadGuard", () => {
  it.effect("starts runs without waiting while the machine is calm", () =>
    withGuard({}, (_pressure, guard) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* guard.request(first), "admit");
        assert.deepStrictEqual((yield* guard.state).held, []);
      }),
    ),
  );

  it.effect("holds an agent run that would dip into this machine's own reserve", () =>
    withGuard(
      { loadGuard: { reserve: { memoryGb: 2.5, cpu: 1 } } },
      (
        _pressure,
        guard,
        _loadSample,
        _failReads,
        _memoryFreeShare,
        _diskFreeBytes,
        _rh,
        memoryGb,
      ) =>
        Effect.gen(function* () {
          yield* Ref.set(memoryGb, { availableGb: 3, totalGb: 16, cpuFreeCores: 4 });
          yield* resample;
          // Light (0.5 GB) fits in the 0.5 GB above the reserve.
          assert.strictEqual(
            yield* guard.request({
              ...first,
              origin: Effect.succeed("agent" as const),
              jobClass: Effect.succeed("light" as const),
            }),
            "admit",
          );
          // Heavy (4 GB) would dip into the reserve, so this machine holds it.
          assert.strictEqual(
            yield* guard.request({
              ...second,
              origin: Effect.succeed("agent" as const),
              jobClass: Effect.succeed("heavy" as const),
            }),
            "hold",
          );
          assert.deepStrictEqual(
            (yield* guard.state).held.map((run) => [run.runId, run.reason]),
            [[second.runId, "memory"]],
          );
        }),
    ),
  );

  it.effect(
    "holds new runs under severe pressure, shows them, and starts the oldest first when it drops",
    () =>
      withGuard({}, (pressure, guard) =>
        Effect.gen(function* () {
          yield* Ref.set(pressure, SEVERE_MEMORY);
          yield* resample;
          assert.strictEqual(yield* guard.request(first), "hold");
          yield* TestClock.adjust("1 second");
          assert.strictEqual(yield* guard.request(second), "hold");
          const held = yield* guard.state;
          assert.strictEqual(held.level, "severe");
          assert.deepStrictEqual(held.reasons, ["memory"]);
          assert.deepStrictEqual(
            held.held.map((run) => [run.runId, run.reason]),
            [
              [first.runId, "memory"],
              [second.runId, "memory"],
            ],
          );

          yield* Ref.set(pressure, CALM_HOST_PRESSURE);
          yield* resample;
          assert.strictEqual(yield* guard.request(second), "hold");
          assert.strictEqual(yield* guard.request(first), "admit");
          assert.strictEqual(yield* guard.request(second), "hold");
          yield* TestClock.adjust("46 seconds");
          assert.strictEqual(yield* guard.request(second), "admit");
          assert.deepStrictEqual((yield* guard.state).held, []);
        }),
      ),
  );

  it.effect("never holds a run that was already let through when it asks again", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* guard.request(first), "admit");
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("starts a waiting run at once when asked to start now", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        assert.isFalse(yield* guard.startNow(second.runId));
        assert.isTrue(yield* guard.startNow(first.runId));
        assert.strictEqual(yield* guard.request(first), "admit");
        assert.deepStrictEqual((yield* guard.state).held, []);
      }),
    ),
  );

  it.effect("remembers start-now for a run that has not asked yet", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        // A steer can arrive before the worker's first ask; the intent must survive until it does.
        assert.isFalse(yield* guard.startNow(first.runId));
        assert.strictEqual(yield* guard.request(first), "admit");
        assert.deepStrictEqual((yield* guard.state).held, []);
      }),
    ),
  );

  it.effect("does not remember start-now for a run that is not queued or starting", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.isFalse(yield* guard.startNow(first.runId, Effect.succeed(false)));
        assert.strictEqual(yield* guard.request(first), "hold");
      }),
    ),
  );

  it.effect("lets work that must not wait through", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(
          yield* guard.request({ ...first, exempt: Effect.succeed(true) }),
          "admit",
        );
        assert.deepStrictEqual((yield* guard.state).held, []);
      }),
    ),
  );

  it.effect("stops holding a run after the longest wait", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        let started = false;
        yield* guard
          .awaitAdmission(first)
          .pipe(Effect.andThen(Effect.sync(() => void (started = true))), Effect.forkChild);
        yield* TestClock.adjust("19 minutes");
        assert.isFalse(started);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(started);
      }),
    ),
  );

  it.effect("waits for admission, then continues once the load drops", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        let started = false;
        yield* guard
          .awaitAdmission(first)
          .pipe(Effect.andThen(Effect.sync(() => void (started = true))), Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        assert.isFalse(started);
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(started);
      }),
    ),
  );

  it.effect("starts everything when turned off", () =>
    withGuard({ loadGuard: { enabled: false } }, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "admit");
        assert.strictEqual((yield* guard.state).level, "calm");
      }),
    ),
  );

  it.effect("tells agents why a thread waits without changing the queue", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* guard.holdReason(first.threadId), null);
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.holdReason(first.threadId), "memory");
        assert.deepStrictEqual((yield* guard.state).held, []);
      }),
    ),
  );

  it("reads swap use from sysctl output", () => {
    assert.strictEqual(
      LoadGuard.parseSwapUsedBytes(
        "total = 8192.00M  used = 7781.06M  free = 410.94M  (encrypted)",
      ),
      7781.06 * 1024 ** 2,
    );
    assert.strictEqual(LoadGuard.parseSwapUsedBytes("nothing"), null);
  });

  it.effect("serves runs that arrive in the same millisecond in arrival order", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        assert.strictEqual(yield* guard.request(second), "hold");
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "hold");
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("releases a cancelled deferred start and its override", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request({ ...first, effectId: "effect:first" }), "hold");
        assert.strictEqual(yield* guard.request({ ...second, effectId: "effect:second" }), "hold");
        assert.isTrue(yield* guard.startNow(first.runId));
        yield* guard.releaseEffects(["effect:first"]);
        assert.isFalse(yield* guard.startNow(first.runId));
        assert.deepStrictEqual(
          (yield* guard.state).held.map((item) => item.runId),
          [second.runId],
        );
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "admit");
      }),
    ),
  );

  it.effect("preserves arrival order when waiters miss a heartbeat during a stall", () =>
    withGuard({ loadGuard: { startSpacingSeconds: 0 } }, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        assert.strictEqual(yield* guard.request(second), "hold");
        yield* TestClock.adjust("20 seconds");
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "hold");
        assert.strictEqual(yield* guard.request(first), "admit");
        assert.strictEqual(yield* guard.request(second), "admit");
      }),
    ),
  );

  it.effect("does not let an abandoned place block newer work indefinitely", () =>
    withGuard({ loadGuard: { startSpacingSeconds: 0 } }, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        yield* TestClock.adjust("20 seconds");
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "hold");
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(yield* guard.request(second), "admit");
      }),
    ),
  );

  it.effect("keeps sampling after a failed sample", () =>
    withGuard({}, (pressure, guard, _loadSample, failReads) =>
      Effect.gen(function* () {
        yield* Ref.set(failReads, true);
        yield* resample;
        yield* Ref.set(failReads, false);
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual((yield* guard.state).level, "severe");
        assert.deepStrictEqual((yield* guard.state).reasons, ["memory"]);
      }),
    ),
  );

  it.effect("lets a run still in line start now after a stall pruned its waiter", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        yield* TestClock.adjust("20 seconds");
        assert.deepStrictEqual((yield* guard.state).held, []);
        assert.isTrue(yield* guard.startNow(first.runId));
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("keeps a start-now override across a stall", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        assert.isTrue(yield* guard.startNow(first.runId));
        yield* TestClock.adjust("20 seconds");
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("keeps a run's place and wait through a stall longer than the stale limit", () =>
    withGuard({ loadGuard: { maxWaitMinutes: 20 } }, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        yield* TestClock.adjust("19 minutes");
        assert.strictEqual(yield* guard.request(first), "hold");
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("does not spend the admission on worktree preparation", () =>
    withGuard({ loadGuard: { startSpacingSeconds: 0 } }, (pressure, guard) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* guard.request({ ...first, preparation: true }), "admit");

        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        assert.strictEqual(yield* guard.request(second), "hold");

        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "hold");
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("holds only while the CPUs are busy, not for a high load average at idle", () =>
    withGuard({}, (_pressure, guard, loadSample) =>
      Effect.gen(function* () {
        yield* Ref.set(loadSample, { loadPerCpu: 5, cpuIdle: 0.05 });
        yield* TestClock.adjust("40 seconds");
        assert.deepStrictEqual((yield* guard.state).reasons, ["cpu"]);
        assert.strictEqual(yield* guard.request(first), "hold");
        yield* guard.release(first.runId);

        yield* Ref.set(loadSample, { loadPerCpu: 5, cpuIdle: 0.85 });
        yield* TestClock.adjust("40 seconds");
        assert.strictEqual((yield* guard.state).level, "calm");
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("keeps a user's worktree preparation outside the helper queue", () =>
    withGuard({ loadGuard: { startSpacingSeconds: 0 } }, (_pressure, guard) =>
      Effect.gen(function* () {
        const user = { ...first, origin: Effect.succeed("user" as const) };
        assert.strictEqual(yield* guard.request({ ...user, preparation: true }), "admit");
        assert.strictEqual(
          yield* guard.request({ ...second, origin: Effect.succeed("agent" as const) }),
          "admit",
        );
        assert.strictEqual(yield* guard.request(user), "admit");
      }),
    ),
  );

  it.effect("holds only work an agent started when only agents wait", () =>
    withGuard({ loadGuard: { scope: "agentStarted" } }, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(
          yield* guard.request({ ...first, origin: Effect.succeed("user" as const) }),
          "admit",
        );
        assert.strictEqual(
          yield* guard.request({ ...second, origin: Effect.succeed("agent" as const) }),
          "hold",
        );
        assert.deepStrictEqual(
          (yield* guard.state).held.map((held) => [held.runId, held.reason]),
          [[second.runId, "memory"]],
        );
      }),
    ),
  );

  it.effect("holds a helper while the machine runs as many as its owner allows", () =>
    withGuard(
      { loadGuard: { maxHelpers: 2 } },
      (_pressure, guard, _l, _f, _m, _d, runningHelpers) =>
        Effect.gen(function* () {
          const agent = { origin: Effect.succeed("agent" as const) };
          yield* Ref.set(runningHelpers, [helper("a"), helper("b"), first.threadId]);
          assert.strictEqual(yield* guard.request({ ...first, ...agent }), "hold");
          assert.deepStrictEqual(
            (yield* guard.state).held.map((held) => [held.runId, held.reason]),
            [[first.runId, "helperLimit"]],
          );
          assert.strictEqual(yield* guard.holdReason(first.threadId), "helperLimit");
          // The user's own turn, and work that must not wait, never queue behind it.
          assert.strictEqual(
            yield* guard.request({ ...second, origin: Effect.succeed("user" as const) }),
            "admit",
          );
          assert.strictEqual(
            yield* guard.request({ ...third, ...agent, exempt: Effect.succeed(true) }),
            "admit",
          );
          yield* Ref.set(runningHelpers, [helper("a"), first.threadId]);
          assert.strictEqual(yield* guard.request({ ...first, ...agent }), "admit");
        }),
    ),
  );

  it.effect("does not count held helpers against each other once a slot frees", () =>
    withGuard(
      { loadGuard: { maxHelpers: 1 } },
      (_pressure, guard, _l, _f, _m, _d, runningHelpers) =>
        Effect.gen(function* () {
          const agent = { origin: Effect.succeed("agent" as const) };
          yield* Ref.set(runningHelpers, [helper("a"), second.threadId, third.threadId]);
          assert.strictEqual(yield* guard.request({ ...second, ...agent }), "hold");
          assert.strictEqual(yield* guard.request({ ...third, ...agent }), "hold");
          yield* Ref.set(runningHelpers, [second.threadId, third.threadId]);
          assert.strictEqual(yield* guard.request({ ...second, ...agent }), "admit");
          assert.strictEqual(yield* guard.request({ ...third, ...agent }), "hold");
        }),
    ),
  );

  it.effect("names memory, not the helper limit, once a held helper's slot frees under load", () =>
    withGuard(
      { loadGuard: { maxHelpers: 1 } },
      (_pressure, guard, _l, _f, memoryFreeShare, _d, runningHelpers) =>
        Effect.gen(function* () {
          const agent = { origin: Effect.succeed("agent" as const) };
          yield* Ref.set(runningHelpers, [helper("a"), first.threadId]);
          assert.strictEqual(yield* guard.request({ ...first, ...agent }), "hold");
          yield* Ref.set(runningHelpers, [first.threadId]);
          yield* Ref.set(memoryFreeShare, 0.05);
          yield* resample;
          assert.strictEqual(yield* guard.request({ ...first, ...agent }), "hold");
          assert.strictEqual(yield* guard.holdReason(first.threadId), "memory");
        }),
    ),
  );

  it.effect("sets no helper limit by default", () =>
    withGuard({}, (_pressure, guard, _l, _f, _m, _d, runningHelpers) =>
      Effect.gen(function* () {
        yield* Ref.set(
          runningHelpers,
          Array.from({ length: 40 }, (_, index) => helper(String(index))),
        );
        assert.strictEqual(
          yield* guard.request({ ...first, origin: Effect.succeed("agent" as const) }),
          "admit",
        );
      }),
    ),
  );

  it.effect("holds only agent-started work by default, so a user's own turn starts", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        assert.strictEqual(
          yield* guard.request({ ...first, origin: Effect.succeed("user" as const) }),
          "admit",
        );
        assert.strictEqual(
          yield* guard.request({ ...second, origin: Effect.succeed("agent" as const) }),
          "hold",
        );
      }),
    ),
  );

  it.effect("holds while little memory is free, naming the share", () =>
    withGuard({}, (_pressure, guard, _loadSample, _failReads, memoryFreeShare) =>
      Effect.gen(function* () {
        yield* Ref.set(memoryFreeShare, 0.05);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        const held = yield* guard.state;
        assert.deepStrictEqual(held.reasons, ["memory"]);
        assert.deepStrictEqual(held.held[0]?.measure, { value: 5, unit: "percentFree" });
        yield* Ref.set(memoryFreeShare, 0.2);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect(
    "queue bypass holds preparation and launch on a critical disk even with disk grading off",
    () =>
      withGuard({ loadGuard: { diskEnabled: false } }, (_p, guard, _l, _f, _m, diskFreeBytes) =>
        Effect.gen(function* () {
          yield* Ref.set(diskFreeBytes, 1024 ** 3);
          yield* resample;
          const bypass = Effect.succeed(true);
          for (const preparation of [true, false]) {
            assert.strictEqual(
              yield* guard.request({ ...first, preparation, exempt: bypass, bypass }),
              "hold",
            );
            assert.strictEqual((yield* guard.state).held[0]?.reason, "disk");
          }
          yield* Ref.set(diskFreeBytes, 3 * 1024 ** 3);
          yield* resample;
          assert.strictEqual(yield* guard.request({ ...first, exempt: bypass, bypass }), "admit");
        }),
      ),
  );

  it.effect("holds while disk space is low, naming the space left", () =>
    withGuard({}, (_pressure, guard, _loadSample, _failReads, _memoryFreeShare, diskFreeBytes) =>
      Effect.gen(function* () {
        yield* Ref.set(diskFreeBytes, 4 * 1024 ** 3);
        yield* resample;
        assert.strictEqual(yield* guard.request(first), "hold");
        const held = yield* guard.state;
        assert.deepStrictEqual(held.reasons, ["disk"]);
        assert.deepStrictEqual(held.held[0]?.measure, { value: 4, unit: "gibibytesFree" });
      }),
    ),
  );

  it.effect("starts work while memory is switched off, however little is free", () =>
    withGuard(
      { loadGuard: { memoryEnabled: false } },
      (pressure, guard, _ls, _fr, memoryFreeShare) =>
        Effect.gen(function* () {
          yield* Ref.set(pressure, SEVERE_MEMORY);
          yield* Ref.set(memoryFreeShare, 0.02);
          yield* resample;
          assert.deepStrictEqual((yield* guard.state).reasons, []);
          assert.strictEqual(yield* guard.request(first), "admit");
        }),
    ),
  );

  it.effect("starts work while processor load is switched off", () =>
    withGuard({ loadGuard: { cpuEnabled: false } }, (pressure, guard, loadSample) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_CPU);
        yield* Ref.set(loadSample, { loadPerCpu: 9, cpuIdle: 0.02 });
        yield* TestClock.adjust("40 seconds");
        assert.deepStrictEqual((yield* guard.state).reasons, []);
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("starts work while disk space is switched off", () =>
    withGuard({ loadGuard: { diskEnabled: false } }, (_p, guard, _ls, _fr, _mf, diskFreeBytes) =>
      Effect.gen(function* () {
        yield* Ref.set(diskFreeBytes, 2 * 1024 ** 3);
        yield* resample;
        assert.deepStrictEqual((yield* guard.state).reasons, []);
        assert.strictEqual(yield* guard.request(first), "admit");
      }),
    ),
  );

  it.effect("forgets a run that was stopped while it waited", () =>
    withGuard({}, (pressure, guard) =>
      Effect.gen(function* () {
        yield* Ref.set(pressure, SEVERE_MEMORY);
        yield* resample;
        const waiting = yield* guard.awaitAdmission(first).pipe(Effect.forkChild);
        yield* TestClock.adjust("4 seconds");
        assert.strictEqual((yield* guard.state).held.length, 1);
        yield* Fiber.interrupt(waiting);
        assert.deepStrictEqual((yield* guard.state).held, []);
        assert.isFalse(yield* guard.startNow(first.runId));
        yield* Ref.set(pressure, CALM_HOST_PRESSURE);
        yield* resample;
        assert.strictEqual(yield* guard.request(second), "admit");
      }),
    ),
  );
});
