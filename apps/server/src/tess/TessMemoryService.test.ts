import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as ServerConfig from "../config.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";

const layerKernel = TessKernel.layer.pipe(
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-memory-" })),
  Layer.provide(NodeServices.layer),
);

const layerTest = TessMemoryService.layer.pipe(
  Layer.provide(layerKernel),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-memory-" })),
  Layer.provide(NodeServices.layer),
);

/** The memory service plus the kernel stores, for tests that seed mind rows directly. */
const layerWithKernel = Layer.merge(layerTest, layerKernel);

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

it.effect("confirming forget prunes derived owner traits through the orphaned mind metadata", () =>
  Effect.gen(function* () {
    const memory = yield* TessMemoryService.TessMemoryService;
    const kernel = yield* TessKernel.TessKernelService;
    const episode = yield* kernel
      .run((stores) => {
        const id = stores.memory.remember({
          text: "Typed: I like quiet hotels.",
          kind: "episodic",
          scope: TessMemoryService.TESS_OWNER_MEMORY_SCOPE,
          provenance: "test",
          subject: "owner",
        });
        stores.mind.retriever.setMeta(id, { eventAt: 1000, sessionId: "s1", messageId: "m1" });
        stores.mind.owner.observe({
          facet: "preference",
          key: "quiet hotels",
          statement: "I like quiet hotels.",
          subject: "owner",
          evidence: [id],
          confidence: 0.75,
        });
        return id;
      })
      .pipe(Effect.orDie);
    expect(
      yield* kernel.run((stores) => stores.mind.owner.list("owner")).pipe(Effect.orDie),
    ).toHaveLength(1);
    const preview = yield* memory.forget({
      selector: { type: "id", id: episode },
      phase: { phase: "preview" },
    });
    if (preview.phase !== "preview") throw new Error("Expected preview");
    expect(
      yield* memory.forget({
        selector: { type: "id", id: episode },
        phase: { phase: "confirm", token: preview.token },
      }),
    ).toEqual({ phase: "confirm", deleted: 1 });
    const remaining = yield* kernel
      .run((stores) => ({
        traits: stores.mind.owner.list("owner").length,
        meta: Number(
          stores.database.sql.prepare("SELECT COUNT(*) AS n FROM mind_memory_meta").get()?.n,
        ),
      }))
      .pipe(Effect.orDie);
    expect(remaining).toEqual({ traits: 0, meta: 0 });
    // A memory saved through the service has no meta row to leave behind, so the prune travels
    // with the ids forget deleted rather than with an orphan sweep.
    const saved = yield* memory.save({ text: "Krish likes rooftop bars." });
    yield* kernel
      .run((stores) =>
        stores.mind.owner.observe({
          facet: "preference",
          key: "rooftop bars",
          statement: "Krish likes rooftop bars.",
          subject: "owner",
          evidence: [saved.id],
          confidence: 0.7,
        }),
      )
      .pipe(Effect.orDie);
    const savedPreview = yield* memory.forget({
      selector: { type: "id", id: saved.id },
      phase: { phase: "preview" },
    });
    if (savedPreview.phase !== "preview") throw new Error("Expected preview");
    yield* memory.forget({
      selector: { type: "id", id: saved.id },
      phase: { phase: "confirm", token: savedPreview.token },
    });
    expect(
      yield* kernel.run((stores) => stores.mind.owner.list("owner").length).pipe(Effect.orDie),
    ).toBe(0);
  }).pipe(Effect.provide(layerWithKernel), Effect.scoped),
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

it.effect("attributes personal facts only from trusted typed or host voice signals", () =>
  withMemory((memory) =>
    Effect.gen(function* () {
      yield* memory.captureTurn({
        input: "My editor is Vim.",
        provenance: "synthetic:typed",
        speaker: { type: "typed_owner" },
      });
      yield* memory.captureTurn({
        input: "My terminal is Ghostty.",
        provenance: "synthetic:voice",
        speaker: { type: "voice", isOwner: true, source: "host_mic" },
      });
      yield* memory.captureTurn({
        input: "My editor is Emacs.",
        provenance: "synthetic:remote",
        speaker: { type: "voice", isOwner: true, source: "remote_client" },
      });
      yield* memory.captureTurn({
        input: "My editor is Helix.",
        provenance: "synthetic:guest",
        speaker: { type: "guest", profileId: "guest-1" },
      });
      const rows = yield* memory.list();
      expect(rows.find((row) => row.text.includes("Vim"))?.subject).toBe("owner");
      expect(rows.find((row) => row.text.includes("Ghostty"))?.subject).toBe("owner");
      expect(rows.find((row) => row.text.includes("Emacs"))?.subject).toBe("unknown");
      expect(rows.find((row) => row.text.includes("Helix"))?.subject).toBe("guest:guest-1");
    }),
  ),
);

it.effect(
  "corrects a memory immediately while preserving history and refusing stale revisions",
  () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const original = yield* memory.save({ text: "The synthetic preference is tea" });
        const [before] = yield* memory.list();
        if (!before) throw new Error("Expected memory");
        const corrected = yield* memory.correct({
          id: original.id,
          text: "The synthetic preference is coffee",
          provenance: "synthetic:correction",
          expectedRevision: before.revision,
        });
        const current = yield* memory.list();
        expect(current).toHaveLength(1);
        expect(current[0]?.id).toBe(corrected.id);
        expect(current[0]?.subject).toBe("unknown");
        expect(
          (yield* memory.list({ includeSuperseded: true })).find((item) => item.id === original.id)
            ?.supersededBy,
        ).toBe(corrected.id);
        const stale = yield* memory
          .correct({
            id: corrected.id,
            text: "water",
            provenance: "synthetic:later",
            expectedRevision: 99,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(stale)).toBe(true);
        expect((yield* memory.list())[0]?.text).toContain("coffee");
        const preview = yield* memory.forget({
          selector: { type: "id", id: corrected.id },
          phase: { phase: "preview" },
        });
        if (preview.phase !== "preview") throw new Error("Expected preview");
        expect(preview.count).toBe(2);
        yield* memory.forget({
          selector: { type: "id", id: corrected.id },
          phase: { phase: "confirm", token: preview.token },
        });
        expect(yield* memory.list({ includeSuperseded: true })).toEqual([]);
      }),
    ),
);

it.effect("filters subjects in browse and exports superseded local history", () =>
  withMemory((memory) =>
    Effect.gen(function* () {
      const owner = yield* memory.save({ text: "Owner synthetic fact", subject: "owner" });
      const guest = yield* memory.save({ text: "Guest synthetic fact", subject: "guest:ava" });
      expect((yield* memory.list({ subject: "owner" })).map((item) => item.id)).toEqual([owner.id]);
      expect((yield* memory.list({ subject: "guest:ava" })).map((item) => item.id)).toEqual([
        guest.id,
      ]);
      expect((yield* memory.list({ query: "Guest", subject: "guest:ava" }))[0]?.id).toBe(guest.id);
      const exportedBefore = yield* memory.exportMemories();
      expect(exportedBefore).toHaveLength(2);
      const corrected = yield* memory.correct({
        id: owner.id,
        text: "Owner corrected synthetic fact",
        provenance: "synthetic:test",
        expectedRevision: 1,
      });
      const exported = yield* memory.exportMemories({ subject: "owner" });
      expect(exported.map((item) => item.id)).toEqual([owner.id, corrected.id]);
      expect(exported[0]?.supersededBy).toBe(corrected.id);
      const invalid = yield* memory.list({ subject: "guest:" }).pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
      if (Result.isFailure(invalid)) expect(invalid.failure.code).toBe("invalid_subject");
    }),
  ),
);
