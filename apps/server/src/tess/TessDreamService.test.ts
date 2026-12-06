import type { TessSessionArchiveRecord, TessSessionArchiveSummary } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMemory from "./TessMemoryService.ts";
import * as TessDream from "./TessDreamService.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";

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
    if (!dreamId) throw new Error("Expected dream proposal");
    const dream = yield* service.get(dreamId);
    expect(dream.model).toBe("synthetic-model");
    expect(dream.changes[0]?.sources[0]?.id).toBe(source);
    expect((yield* service.list).map((item) => item.id)).toContain(dreamId);
    const first = dream.changes[0];
    const second = dream.changes[1];
    if (!first || !second) throw new Error("Expected changes");
    const memoryEvent = yield* Effect.forkChild(Stream.runHead(memory.events));
    yield* Effect.yieldNow;
    yield* service.act({ type: "accept", changeId: first.id });
    expect(yield* Fiber.join(memoryEvent)).toMatchObject({
      _tag: "Some",
      value: { type: "memories_changed", reason: "dreamed" },
    });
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
    yield* service.setSettings({
      ...state.settings,
      enabled: true,
      allowRemote: false,
      idleMs: 60_000,
    });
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

it.effect("uses Tess's configured subscription model for dreaming and closes its session", () =>
  Effect.gen(function* () {
    let sourceId = "";
    let usedModel = "";
    let closed = false;
    const adapter = Layer.mock(TessSubscriptionAdapter.TessSubscriptionAdapter)({
      streamTurn: (request) => {
        usedModel = request.model;
        return Stream.fromIterable([
          {
            type: "text_delta" as const,
            text: JSON.stringify({
              proposals: [
                {
                  operation: "upsert_memory",
                  subject: "owner",
                  scope: "project",
                  text: "Inference: synthetic preference",
                  reason: "synthetic evidence",
                  sourceIds: [sourceId],
                  layer: "semantic",
                },
              ],
            }),
          },
        ]);
      },
      closeSession: () =>
        Effect.sync(() => {
          closed = true;
          return true;
        }),
    });
    const layerSubscription = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          tessRuntime: {
            enabled: true,
            providerMode: "subscription-cli",
            subscriptionProviderInstanceId: "synthetic",
            subscriptionModel: "subscription-model",
          },
        }),
      ),
      Layer.provide(adapter),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-subscription-dream-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      const settings = (yield* service.control).settings;
      yield* service.setSettings({ ...settings, enabled: true, allowRemote: true, idleMs: 60_000 });
      sourceId = yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "episodic",
          text: "Synthetic source",
          scope: "project",
          provenance: "session:1",
          subject: "owner",
        }),
      );
      const result = yield* service.run({ force: true });
      expect(result.model).toBe("subscription-cli:subscription-model");
      expect(result.dreamId).not.toBeNull();
      expect(usedModel).toBe("subscription-model");
      expect(closed).toBe(true);
    }).pipe(Effect.provide(layerSubscription), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("uses a loopback model while remote dreaming is disabled", () =>
  Effect.gen(function* () {
    let sourceId = "";
    const model = Layer.mock(TessModelClient.TessModelClient)({
      streamChat: () =>
        Stream.fromIterable([
          {
            type: "text_delta" as const,
            text: JSON.stringify({
              proposals: [
                {
                  operation: "upsert_memory",
                  subject: "owner",
                  scope: "project",
                  text: "Inference: synthetic local reflection",
                  reason: "synthetic",
                  sourceIds: [sourceId],
                  layer: "semantic",
                },
              ],
            }),
          },
        ]),
    });
    const localLayer = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          tessRuntime: {
            enabled: true,
            providerMode: "openai-compatible",
            baseUrl: "http://127.0.0.1:1234/v1",
            model: "local-model",
          },
        }),
      ),
      Layer.provide(model),
      Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-local-dream-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      const settings = (yield* service.control).settings;
      yield* service.setSettings({
        ...settings,
        enabled: true,
        allowRemote: false,
        idleMs: 60_000,
      });
      sourceId = yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "episodic",
          text: "Synthetic source",
          scope: "project",
          provenance: "session:1",
          subject: "owner",
        }),
      );
      const result = yield* service.run({ force: true });
      expect(result.status).toBe("completed");
      expect(result.model).toBe("openai-compatible:local-model");
      expect(result.dreamId).not.toBeNull();
    }).pipe(Effect.provide(localLayer), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("replays only matching scrubbed session evidence into the dream model", () =>
  Effect.gen(function* () {
    let sent = "";
    const trace = {
      messages: [{ role: "user" as const, content: "I prefer tea. sk-proj-syntheticKey12345" }],
      tools: [],
      confirmations: [],
      meta: {
        thread_id: "test",
        title: "test",
        run_id: "matching-turn",
        provider_instance: "test",
        label: null,
        model: "test",
        outcome: "completed" as const,
        started_at: "1970-01-01T00:00:00.000Z",
        first_token_ms: null,
        first_sentence_ms: null,
        total_ms: 1,
      },
    };
    const summary: TessSessionArchiveSummary = {
      sessionId: "archive-1",
      logicalSessionId: "default",
      state: "ended" as const,
      startedAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
      endedAt: "1970-01-01T00:00:00.000Z",
      endReason: "grace_expired" as const,
      summary: null,
      pinnedRaw: false,
      compactedAt: null,
      rawRetentionExpiresAt: null,
      dreamPending: false,
      dreamAttempts: 0,
      dreamNextRetryAt: null,
      messageCount: 1,
      traceCount: 1,
    };
    const archives = Layer.mock(TessSessionArchiveService.TessSessionArchiveService)({
      list: Effect.succeed([summary]),
      registerPreCompactHook: () => Effect.void,
      read: () =>
        Effect.succeed({
          ...summary,
          messages: trace.messages,
          traces: [
            trace,
            {
              ...trace,
              meta: { ...trace.meta, run_id: "unrelated-turn" },
              messages: [{ role: "user" as const, content: "unrelated-private-canary" }],
            },
          ],
        } satisfies TessSessionArchiveRecord),
    });
    const model = Layer.mock(TessModelClient.TessModelClient)({
      streamChat: (request) => {
        sent = request.messages[0]?.role === "user" ? request.messages[0].content : "";
        return Stream.fromIterable([{ type: "text_delta" as const, text: '{"proposals":[]}' }]);
      },
    });
    const replayLayer = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(archives),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          tessRuntime: {
            enabled: true,
            providerMode: "openai-compatible",
            baseUrl: "http://127.0.0.1:1234/v1",
            model: "local",
          },
        }),
      ),
      Layer.provide(model),
      Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-replay-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "semantic",
          text: "I prefer tea",
          scope: "project",
          provenance: "turn:matching-turn",
          subject: "unknown",
        }),
      );
      const settings = (yield* service.control).settings;
      yield* service.setSettings({
        ...settings,
        enabled: true,
        allowRemote: false,
        idleMs: 60_000,
      });
      expect((yield* service.run({ force: true })).status).toBe("completed");
      expect(sent).toContain("I prefer tea.");
      expect(sent).not.toContain("sk-proj-syntheticKey12345");
      expect(sent).not.toContain("unrelated-private-canary");
      expect(sent).toContain("[redacted]");
      expect(sent).toContain("turn:matching-turn");
    }).pipe(Effect.provide(replayLayer), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("requires fresh machine and session idle evidence for scheduled dreaming", () =>
  Effect.gen(function* () {
    const idle = yield* Ref.make(false);
    const power = Layer.mock(HostPowerMonitor.HostPowerMonitor)({
      snapshot: Ref.get(idle).pipe(
        Effect.map((value) => ({
          source: "electron-main" as const,
          idle: value ? ("true" as const) : ("false" as const),
          idleSeconds: value ? 120 : 0,
          locked: "false" as const,
          suspended: false,
          onBattery: "false" as const,
          lowPowerMode: "false" as const,
          thermalState: "nominal" as const,
          stale: false,
          updatedAt: DateTime.makeUnsafe(0),
        })),
      ),
    });
    const session = Layer.mock(TessSessionLifecycle.TessSessionLifecycle)({
      minimumIdleMs: Effect.succeed(120_000),
      status: () =>
        Effect.succeed({
          sessionId: "default",
          state: "active",
          maintainSession: false,
          idleMs: 120_000,
          inactivityTimeoutMs: 900_000,
          endPromptGraceMs: 25_000,
          promptExpiresAt: null,
        }),
    });
    const layerIdle = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(power),
      Layer.provide(session),
      Layer.provide(
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(true) }),
      ),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-idle-dream-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      const settings = (yield* service.control).settings;
      yield* service.setSettings({
        ...settings,
        enabled: true,
        allowRemote: false,
        idleMs: 60_000,
      });
      yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "episodic",
          text: "synthetic source",
          scope: "project",
          provenance: "session:1",
          subject: "owner",
        }),
      );
      expect((yield* service.run()).reason).toBe("not_idle");
      yield* Ref.set(idle, true);
      expect((yield* service.run()).status).toBe("completed");
    }).pipe(Effect.provide(layerIdle), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("turning dreaming off interrupts a running subscription request", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const neverFinished = yield* Deferred.make<void>();
    let closed = false;
    const adapter = Layer.mock(TessSubscriptionAdapter.TessSubscriptionAdapter)({
      streamTurn: () =>
        Stream.unwrap(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(neverFinished)),
            Effect.as(Stream.empty),
          ),
        ),
      closeSession: () =>
        Effect.sync(() => {
          closed = true;
          return true;
        }),
    });
    const layerSubscription = TessDream.layer.pipe(
      Layer.provideMerge(TessMemory.layer),
      Layer.provideMerge(TessKernel.layer),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          tessRuntime: {
            enabled: true,
            providerMode: "subscription-cli",
            subscriptionProviderInstanceId: "synthetic",
            subscriptionModel: "subscription-model",
          },
        }),
      ),
      Layer.provide(adapter),
      Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-cancel-dream-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      const service = yield* TessDream.TessDreamService;
      const settings = (yield* service.control).settings;
      yield* service.setSettings({ ...settings, enabled: true, allowRemote: true, idleMs: 60_000 });
      yield* kernel.run((stores) =>
        stores.memory.remember({
          kind: "episodic",
          text: "Synthetic source",
          scope: "project",
          provenance: "session:1",
          subject: "owner",
        }),
      );
      const worker = yield* Effect.forkChild(service.run({ force: true }));
      yield* Deferred.await(started);
      yield* service.setSettings({
        ...settings,
        enabled: false,
        allowRemote: true,
        idleMs: 60_000,
      });
      expect((yield* Fiber.join(worker)).status).toBe("cancelled");
      expect(closed).toBe(true);
      expect(yield* service.list).toEqual([]);
    }).pipe(Effect.provide(layerSubscription), Effect.scoped);
  }).pipe(Effect.scoped),
);
