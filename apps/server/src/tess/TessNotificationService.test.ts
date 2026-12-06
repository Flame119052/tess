import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as TessNotificationService from "./TessNotificationService.ts";

const layerTest = TessNotificationService.layer.pipe(
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-notifications-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("delivers urgent input requests first in one rate-limited batch", () =>
  Effect.gen(function* () {
    const service = yield* TessNotificationService.TessNotificationService;
    yield* service.enqueue({ kind: "finished", summary: "background build finished" });
    yield* service.enqueue({ kind: "failed", summary: "background build failed" });
    yield* service.enqueue({ kind: "needs_input", summary: "worker needs a decision" });

    const batch = yield* service.deliverDue;
    expect(batch.map((item) => item.kind)).toEqual(["needs_input", "failed", "finished"]);
    const state = yield* service.state;
    expect(state.items.every((item) => item.deliveredAt !== null)).toBe(true);
    expect(yield* service.deliverDue).toEqual([]);

    yield* TestClock.adjust("61 seconds");
    yield* service.enqueue({ kind: "finished", summary: "later work finished" });
    const later = yield* service.deliverDue;
    expect(later.map((item) => item.summary)).toEqual(["later work finished"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("does not deliver while muted, but keeps the items for later", () =>
  Effect.gen(function* () {
    const service = yield* TessNotificationService.TessNotificationService;
    yield* service.enqueue({ kind: "needs_input", summary: "answer needed" });
    yield* service.setMuted(true);
    expect(yield* service.deliverDue).toEqual([]);
    let state = yield* service.state;
    expect(state.items[0]?.deliveredAt).toBeNull();
    yield* service.setMuted(false);
    expect((yield* service.deliverDue).map((item) => item.kind)).toEqual(["needs_input"]);
    state = yield* service.state;
    expect(state.items[0]?.deliveredAt).not.toBeNull();
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("queues a parked voice note with its moment id and delivery reason", () =>
  Effect.gen(function* () {
    const service = yield* TessNotificationService.TessNotificationService;
    yield* service.enqueue({
      kind: "parked",
      summary: "Question parked while others were present",
      momentId: "moment-42",
      reason: "Parked from the voice scene; delivered at a natural break.",
      dedupeKey: "parked:moment-42",
    });

    const state = yield* service.state;
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      kind: "parked",
      momentId: "moment-42",
      reason: "Parked from the voice scene; delivered at a natural break.",
    });
    expect((yield* service.deliverDue).map((item) => item.momentId)).toEqual(["moment-42"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
