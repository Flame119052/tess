import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import { forkParked, forkParkedFiber, ServerActivation } from "./serverActivation.ts";

it.effect("holds parked work until activation, then runs it once", () =>
  Effect.gen(function* () {
    const runs = yield* Ref.make(0);
    const activated = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    yield* forkParked(
      Ref.update(runs, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(finished, undefined)),
      ),
    ).pipe(Effect.provideService(ServerActivation, Deferred.await(activated)), Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(runs), 0);

    yield* Deferred.succeed(activated, undefined);
    yield* Deferred.await(finished);
    assert.equal(yield* Ref.get(runs), 1);
  }).pipe(Effect.scoped),
);

it.effect("runs parked work without waiting when no activation exists", () =>
  Effect.gen(function* () {
    const runs = yield* Ref.make(0);
    const fiber = yield* forkParkedFiber(Ref.update(runs, (count) => count + 1));
    yield* Fiber.join(fiber);
    assert.equal(yield* Ref.get(runs), 1);
  }).pipe(Effect.scoped),
);
