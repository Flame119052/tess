import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as ServerConfig from "../config.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMemory from "./TessMemoryService.ts";
import * as TessPersonal from "./TessPersonalMemoryService.ts";

const layerTest = TessPersonal.layer.pipe(
  Layer.provideMerge(TessMemory.layer),
  Layer.provideMerge(TessKernel.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-personal-" })),
  Layer.provide(NodeServices.layer),
);

it.effect(
  "manages source-backed personal entries and removes them when their evidence is forgotten",
  () =>
    Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessPersonal.TessPersonalMemoryService;
      const memory = yield* TessMemory.TessMemoryService;
      const source = yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "semantic",
          layer: "profile",
          text: "never mention private subject",
          subject: "owner",
          scope: "project",
          provenance: "synthetic:1",
        }),
      );
      yield* service.act({
        type: "alias_add",
        phrase: "that project",
        entityId: "project:a",
        scope: "project",
        subject: "owner",
        sourceId: source,
      });
      yield* service.act({ type: "never_say_add", phrase: "private subject", sourceId: source });
      const state = yield* service.state;
      expect(state.aliases).toHaveLength(1);
      expect(state.neverSay).toHaveLength(1);
      expect(state.card.text).not.toContain("private subject");
      const invalid = yield* service
        .act({
          type: "alias_add",
          phrase: "x",
          entityId: "y",
          scope: "project",
          subject: "guest:",
          sourceId: source,
        })
        .pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
      const preview = yield* memory.forget({
        selector: { type: "id", id: source },
        phase: { phase: "preview" },
      });
      if (preview.phase !== "preview") throw new Error("Expected preview");
      yield* memory.forget({
        selector: { type: "id", id: source },
        phase: { phase: "confirm", token: preview.token },
      });
      const after = yield* service.state;
      expect(after.aliases).toEqual([]);
      expect(after.neverSay).toEqual([]);
      expect(after.card.text).toBe("");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
