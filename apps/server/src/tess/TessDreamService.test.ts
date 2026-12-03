import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessModelClient from "./TessModelClient.ts";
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

it.effect("runs deterministic dreaming with model provenance and exposes cancellation", () =>
  Effect.gen(function* () {
    const kernel = yield* TessKernel.TessKernelService;
    const service = yield* TessDream.TessDreamService;
    const state = yield* service.control;
    yield* service.setSettings({ ...state.settings, enabled: true, idleMs: 60_000 });
    const older = yield* kernel.run((stores) =>
      stores.memory.remember({
        kind: "semantic",
        layer: "profile",
        text: "Krish's editor is VS Code",
        scope: "project",
        provenance: "session:old",
        subject: "owner",
      }),
    );
    yield* kernel.run((stores) =>
      stores.memory.remember({
        kind: "episodic",
        layer: "episodic",
        text: "Krish's editor is Cursor",
        scope: "project",
        provenance: "session:new",
        subject: "owner",
      }),
    );
    yield* kernel.run((stores) =>
      stores.memory.edit("project", older, "Krish's editor is VS Code"),
    );
    const result = yield* service.run({ force: true });
    expect(result.status).toBe("completed");
    expect(result.model).toBe("local-rule-based-v1");
    expect(result.dreamId).not.toBeNull();
    if (result.dreamId === null) throw new Error("Expected dream");
    const dream = yield* service.get(result.dreamId);
    expect(dream.model).toBe("local-rule-based-v1");
    expect(dream.changes.some((change) => change.operation === "upsert_memory")).toBe(true);
    expect(dream.changes.every((change) => change.sources.length > 0)).toBe(true);
    expect((yield* service.control).lastModel).toBe("local-rule-based-v1");

    expect((yield* service.cancel()).cancelled).toBe(false);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("uses the configured remote model only when remote dreaming is allowed", () =>
  Effect.gen(function* () {
    const modelLayer = Layer.mock(TessModelClient.TessModelClient)({
      streamChat: (request) => {
        const content = request.messages[0]?.role === "user" ? request.messages[0].content : "";
        const parsed: unknown = JSON.parse(content);
        const memories =
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as { readonly memories?: ReadonlyArray<{ readonly id?: unknown }> }).memories
            : undefined;
        const sourceIds = (memories ?? [])
          .map((memory) => memory.id)
          .filter((id): id is string => typeof id === "string")
          .slice(0, 2);
        const output = JSON.stringify({
          proposals: [
            {
              operation: "upsert_memory",
              subject: "owner",
              scope: "project",
              text: "Inference: synthetic remote reflection",
              reason: "Synthetic remote planner test.",
              sourceIds,
              layer: "procedural",
            },
          ],
        });
        return Stream.fromIterable([
          { type: "text_delta" as const, text: output },
          { type: "finish" as const, finishReason: "stop" },
        ]);
      },
    });
    const layerRemote = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          tessRuntime: {
            enabled: true,
            providerMode: "openai-compatible",
            baseUrl: "https://model.test/v1",
            model: "dream-model",
          },
        }),
      ),
      Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
      Layer.provide(modelLayer),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-dream-remote-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      const state = yield* service.control;
      yield* service.setSettings({
        ...state.settings,
        enabled: true,
        allowRemote: true,
        idleMs: 60_000,
      });
      for (const text of ["Krish's editor is VS Code", "Krish's editor is Cursor"]) {
        yield* kernel.run((stores) =>
          stores.memory.remember({
            kind: "semantic",
            layer: "profile",
            text,
            scope: "project",
            provenance: "session:remote-test",
            subject: "owner",
          }),
        );
      }
      const result = yield* service.run({ force: true });
      expect(result.status).toBe("completed");
      expect(result.model).toBe("openai-compatible:dream-model");
      if (result.dreamId === null) throw new Error("Expected remote dream");
      const dream = yield* service.get(result.dreamId);
      expect(dream.model).toBe("openai-compatible:dream-model");
      expect(dream.changes[0]?.text).toBe("Inference: synthetic remote reflection");
      expect(dream.changes[0]?.sources.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(layerRemote), Effect.scoped);
  }).pipe(Effect.scoped),
);
