import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as ServerConfig from "../config.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMemory from "./TessMemoryService.ts";
import * as TessDream from "./TessDreamService.ts";

const layerTest = TessDream.layer.pipe(
  Layer.provideMerge(TessMemory.layer),
  Layer.provideMerge(TessKernel.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-dream-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("reviews a sourced dream and refuses rollback after a later edit", () =>
  Effect.gen(function* () {
    const kernel = yield* TessKernel.TessKernelService;
    const service = yield* TessDream.TessDreamService;
    const memory = yield* TessMemory.TessMemoryService;
    const control = yield* service.control;
    expect(control.settings.allowRemote).toBe(true);
    const changed = yield* service.setSettings({
      ...control.settings,
      enabled: true,
      allowRemote: false,
    });
    expect(changed.settings).toMatchObject({ enabled: true, allowRemote: false });
    const source = yield* kernel.run((stores) =>
      stores.memory.remember({
        kind: "episodic",
        text: "synthetic source",
        scope: "project",
        provenance: "session:1",
        subject: "owner",
      }),
    );
    const dreamId = yield* kernel.run((stores) =>
      stores.dreams.propose("synthetic-model", [
        {
          subject: "owner",
          scope: "project",
          text: "synthetic derived",
          reason: "review",
          sourceIds: [source],
        },
        {
          subject: "owner",
          scope: "project",
          text: "second proposal",
          reason: "review",
          sourceIds: [source],
        },
      ]),
    );
    const dream = yield* service.get(dreamId);
    expect(dream.model).toBe("synthetic-model");
    expect(dream.changes[0]?.sources[0]?.id).toBe(source);
    expect((yield* service.list).map((item) => item.id)).toContain(dreamId);
    const first = dream.changes[0];
    const second = dream.changes[1];
    if (!first || !second) throw new Error("Expected changes");
    yield* service.act({ type: "accept", changeId: first.id });
    yield* service.act({ type: "reject", changeId: second.id });
    const accepted = yield* service.get(dreamId);
    expect(accepted.changes.map((change) => change.status)).toEqual(["accepted", "rejected"]);
    const resultId = accepted.changes[0]?.resultId;
    if (!resultId) throw new Error("Expected result");
    yield* memory.edit({ id: resultId, text: "owner edited this" });
    const rollback = yield* service.act({ type: "rollback", dreamId }).pipe(Effect.result);
    expect(Result.isFailure(rollback)).toBe(true);
    expect((yield* service.get(dreamId)).changes[0]?.status).toBe("accepted");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
