import { assert, it } from "@effect/vitest";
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
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LoadGuard from "./LoadGuard.ts";

const SEVERE_MEMORY: HostPressure = { ...CALM_HOST_PRESSURE, memory: "severe" };
const first = { threadId: ThreadId.make("thread:first"), runId: RunId.make("run:first") };
const second = { threadId: ThreadId.make("thread:second"), runId: RunId.make("run:second") };

const withGuard = <A, E>(
  settings: DeepPartial<ServerSettingsValue>,
  use: (pressure: Ref.Ref<HostPressure>, guard: LoadGuard.LoadGuardService) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const pressure = yield* Ref.make<HostPressure>(CALM_HOST_PRESSURE);
    const layer = LoadGuard.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostResources.HostResources, {
            read: Effect.never,
            pressure: Stream.empty,
            readPressure: Ref.get(pressure),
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
      return yield* use(pressure, guard);
    }).pipe(Effect.provide(layer));
  });

const resample = TestClock.adjust("10 seconds");

it.effect("starts runs without waiting while the machine is calm", () =>
  withGuard({}, (_pressure, guard) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* guard.request(first), "admit");
      assert.deepStrictEqual((yield* guard.state).held, []);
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

it.effect("lets work that must not wait through", () =>
  withGuard({}, (pressure, guard) =>
    Effect.gen(function* () {
      yield* Ref.set(pressure, SEVERE_MEMORY);
      yield* resample;
      assert.strictEqual(yield* guard.request({ ...first, exempt: Effect.succeed(true) }), "admit");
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
    LoadGuard.parseSwapUsedBytes("total = 8192.00M  used = 7781.06M  free = 410.94M  (encrypted)"),
    7781.06 * 1024 ** 2,
  );
  assert.strictEqual(LoadGuard.parseSwapUsedBytes("nothing"), null);
});
