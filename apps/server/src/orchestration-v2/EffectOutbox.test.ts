import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const startEffect = (name: string) => ({
  id: `effect:outbox:${name}`,
  commandId: CommandId.make(`command:outbox:${name}`),
  threadId: ThreadId.make(`thread:outbox:${name}`),
  request: {
    type: "provider-turn.start" as const,
    runId: RunId.make(`run:outbox:${name}`),
  },
});

it.effect("a claimed effect read is invalidated by a committed cancellation", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effect = startEffect("cancelled");
    yield* outbox.enqueue([effect]);
    const claimed = yield* outbox.claimNext({ workerId: "worker:outbox-test" });
    assert.isTrue(Option.isSome(claimed));
    assert.strictEqual(Option.getOrThrow(yield* outbox.get(effect.id)).status, "running");

    const cancelled = yield* outbox.cancelUnsettled({
      threadId: effect.threadId,
      effectTypes: ["provider-turn.start"],
      reason: "test cancellation",
    });
    yield* outbox.signalCancellations(cancelled);

    assert.deepEqual(cancelled, [effect.id]);
    assert.strictEqual(Option.getOrThrow(yield* outbox.get(effect.id)).status, "cancelled");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("an unrelated cancellation does not change another claimed effect", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const first = startEffect("first");
    const second = startEffect("second");
    yield* outbox.enqueue([first, second]);
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "worker:outbox-test" })));
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "worker:outbox-test" })));

    const cancelled = yield* outbox.cancelUnsettled({
      threadId: first.threadId,
      effectTypes: ["provider-turn.start"],
      reason: "test cancellation",
    });
    yield* outbox.signalCancellations(cancelled);

    assert.deepEqual(cancelled, [first.id]);
    assert.strictEqual(Option.getOrThrow(yield* outbox.get(second.id)).status, "running");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("process-loss reconcile keeps a user-requested start that never began", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const deferred = {
      ...startEffect("deferred"),
      request: {
        type: "provider-turn.start" as const,
        runId: RunId.make("run:outbox:deferred"),
        startNow: true,
      },
    };
    yield* outbox.enqueue([deferred]);
    const claimed = yield* outbox.claimNext({ workerId: "worker:outbox-test" });
    assert.isTrue(Option.isSome(claimed));
    // A guard defer returns the effect to pending with no attempt spent.
    yield* outbox.defer({ effectId: deferred.id, workerId: "worker:outbox-test", delayMs: 60_000 });

    const kept = {
      ...startEffect("kept"),
      request: {
        type: "provider-turn.start" as const,
        runId: RunId.make("run:outbox:kept"),
        startNow: true,
      },
    };
    const plain = startEffect("plain");
    yield* outbox.enqueue([kept, plain]);

    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 0, cancelled: 1 });
    const keptRow = Option.getOrThrow(yield* outbox.get(kept.id));
    assert.strictEqual(keptRow.status, "pending");
    assert.strictEqual(keptRow.attemptCount, 0);
    assert.strictEqual(Option.getOrThrow(yield* outbox.get(deferred.id)).status, "pending");
    assert.strictEqual(Option.getOrThrow(yield* outbox.get(plain.id)).status, "cancelled");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);
