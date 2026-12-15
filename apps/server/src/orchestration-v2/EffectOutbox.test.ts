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
