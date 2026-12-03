import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as ServerConfig from "../config.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";

const layerTest = TessMemoryService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-memory-" })),
  Layer.provide(NodeServices.layer),
);

const withMemory = <A, E>(
  body: (service: TessMemoryService.TessMemoryService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* TessMemoryService.TessMemoryService;
    return yield* body(service);
  }).pipe(Effect.provide(layerTest), Effect.scoped);

it.effect(
  "lists, searches, edits, pins, previews and confirms forget including forget-everything",
  () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const first = yield* memory.save({ text: "Krish's Tess project lives in t3code" });
        const second = yield* memory.save({
          text: "Decision: Tess uses subscription models first",
        });
        expect((yield* memory.list({ query: "t3code" })).map((item) => item.id)).toEqual([
          first.id,
        ]);
        yield* memory.edit({ id: first.id, text: "Krish's assistant project lives in t3code" });
        expect((yield* memory.list({ query: "assistant" }))[0]?.text).toContain(
          "assistant project",
        );
        yield* memory.pin({ id: first.id, pinned: true });
        expect((yield* memory.list())[0]?.id).toBe(first.id);
        const preview = yield* memory.forget({
          selector: { type: "query", query: "subscription" },
          phase: { phase: "preview" },
        });
        expect(preview).toMatchObject({ phase: "preview", count: 1 });
        if (preview.phase !== "preview") throw new Error("Expected preview");
        expect(
          yield* memory.forget({
            selector: { type: "query", query: "subscription" },
            phase: { phase: "confirm", token: preview.token },
          }),
        ).toEqual({ phase: "confirm", deleted: 1 });
        expect(yield* memory.list({ query: "subscription" })).toEqual([]);
        expect(yield* memory.list({ includeSuperseded: true })).toHaveLength(1);
        const all = yield* memory.forget({
          selector: { type: "all" },
          phase: { phase: "preview" },
        });
        if (all.phase !== "preview") throw new Error("Expected preview");
        expect(all.count).toBe(1);
        expect(
          yield* memory.forget({
            selector: { type: "all" },
            phase: { phase: "confirm", token: all.token },
          }),
        ).toEqual({ phase: "confirm", deleted: 1 });
        expect(yield* memory.list()).toEqual([]);
        expect(second.id).not.toBe(first.id);
      }),
    ),
);

it.effect("refuses memory text and automatic captures that look secret-shaped", () =>
  withMemory((memory) =>
    Effect.gen(function* () {
      const explicit = yield* memory
        .save({ text: "remember token=super-secret-value" })
        .pipe(Effect.result);
      expect(Result.isFailure(explicit)).toBe(true);
      if (Result.isFailure(explicit)) expect(explicit.failure.code).toBe("secret_detected");
      const captured = yield* memory.captureTurn({
        input: "Remember that the Tess project uses t3code. My editor key is abc123.",
        provenance: "test",
      });
      expect(captured).toHaveLength(1);
      const memories = yield* memory.list();
      expect(memories[0]?.text).toBe("the Tess project uses t3code");
      expect(JSON.stringify(memories)).not.toContain("abc123");
    }),
  ),
);

it.effect("does not attribute an unverified speaker's statement to the owner", () =>
  withMemory((memory) =>
    Effect.gen(function* () {
      yield* memory.captureTurn({ input: "My editor is Emacs.", provenance: "turn:synthetic" });
      const [item] = yield* memory.list();
      expect(item?.subject).toBe("unknown");
      expect(item?.text).toBe("Speaker's editor is Emacs");
    }),
  ),
);
