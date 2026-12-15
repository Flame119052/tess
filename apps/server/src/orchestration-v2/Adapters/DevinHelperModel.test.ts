import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import { makeDevinAdapterV2 } from "@t3tools/provider-devin/server";

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect.each([
  { name: "local helper with a different catalog", helper: true, offered: false },
  { name: "linked helper with a different catalog", helper: true, offered: false },
  { name: "helper offered the custom model", helper: true, offered: true },
  { name: "helper with no catalog", helper: true, offered: false, missing: true },
  { name: "helper with a different model select", helper: true, offered: false, select: true },
  { name: "helper with an offered model select", helper: true, offered: true, select: true },
  {
    name: "helper with a richer model state",
    helper: true,
    offered: true,
    select: true,
    shortSelect: true,
  },
  { name: "manual custom choice", helper: false, offered: false },
  { name: "other provider custom choice", helper: true, offered: false, other: true },
] as const)("checks the real Devin session for $name", (scenario) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("devin-fixture");
    const threadId = ThreadId.make("thread-devin-fixture");
    const changes: string[] = [];
    let prompts = 0;
    let sessions = 0;
    const prompted = yield* Deferred.make<void>();
    // The disposable preflight advertised this model; the launched session may differ.
    const probe = ["small", "custom-model"];
    const models = scenario.offered ? probe : ["small"];
    const modelOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "small",
      options: ("shortSelect" in scenario ? ["small"] : models).map((value) => ({
        value,
        name: value,
      })),
    };
    const start = {
      sessionId: "helper-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "helper-session",
        models:
          "missing" in scenario
            ? null
            : {
                currentModelId: "small",
                availableModels: models.map((modelId) => ({ modelId, name: modelId })),
              },
        ...("select" in scenario ? { configOptions: [modelOption] } : {}),
      },
      modelConfigId: undefined,
    };
    const fake = new Proxy(
      {
        start: () =>
          Effect.sync(() =>
            ++sessions === 1
              ? {
                  ...start,
                  sessionId: "probe-session",
                  sessionSetupResult: {
                    sessionId: "probe-session",
                    models: {
                      currentModelId: "small",
                      availableModels: probe.map((modelId) => ({ modelId, name: modelId })),
                    },
                  },
                }
              : start,
          ),
        getEvents: () => Stream.empty,
        drainEvents: Effect.void,
        getConfigOptions: Effect.succeed("select" in scenario ? [modelOption] : []),
        getModeState: Effect.undefined,
        configOptionChanges: Stream.empty,
        setSessionModel: (model: string) =>
          Effect.sync(() => {
            changes.push(model);
            return {};
          }),
        setConfigOption: (_id: string, model: string) =>
          Effect.sync(() => {
            changes.push(model);
            return { configOptions: [modelOption] };
          }),
        prompt: () =>
          Effect.sync(() => {
            prompts++;
          }).pipe(
            Effect.andThen(Deferred.succeed(prompted, undefined)),
            Effect.as({ stopReason: "end_turn" as const }),
          ),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Effect.void) },
    ) as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const probeReport = yield* fake.start();
    assert.isTrue(
      probeReport.sessionSetupResult.models?.availableModels.some(
        (model) => model.modelId === "custom-model",
      ),
    );
    const adapter = yield* "other" in scenario
      ? makeAcpAdapterV2({
          instanceId,
          selfInvocation: { command: "node", entrypoint: undefined },
          flavor: {
            driver: ProviderDriverKind.make("other"),
            capabilities: AcpProviderCapabilitiesV2,
            customModels: ["custom-model"],
            makeRuntime: () => Effect.succeed(fake),
          },
        })
      : makeDevinAdapterV2({
          instanceId,
          selfInvocation: { command: "node", entrypoint: undefined },
          settings: {
            enabled: true,
            binaryPath: "",
            accountsDirectory: "",
            customModels: ["custom-model"],
          },
          environment: {},
          makeRuntime: () => Effect.succeed(fake),
        });
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "custom-model" } as const;
    const opened = yield* adapter
      .openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-fixture"),
        modelSelection,
        runtimePolicy,
        isDelegatedHelper: scenario.helper,
      })
      .pipe(Effect.result);
    if (scenario.helper && !scenario.offered && !("other" in scenario)) {
      if (opened._tag !== "Failure") throw new Error("Expected the session to reject the model");
      assert.match(String(opened.failure.cause), /The agent did not accept the model/);
      assert.deepEqual(changes, []);
      assert.equal(prompts, 0);
      return;
    }
    if (opened._tag === "Failure") return yield* opened.failure;
    const runtime = opened.success;
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        modelSelection,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    yield* Deferred.await(prompted);
    assert.deepEqual(changes, ["custom-model"]);
    assert.equal(prompts, 1);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("revalidates the worker session catalog before sending after an account swap", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("devin-fixture");
    const threadId = ThreadId.make("thread-devin-swap");
    let modelIds = ["small", "custom-model"];
    let prompts = 0;
    const modelOption = () => ({
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "small",
      options: modelIds.map((value) => ({ value, name: value })),
    });
    const start = {
      sessionId: "worker-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "worker-session",
        models: {
          currentModelId: "small",
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
        configOptions: [modelOption()],
      },
      modelConfigId: "model",
    };
    const fake = new Proxy(
      {
        start: () => Effect.succeed(start),
        getEvents: () => Stream.empty,
        drainEvents: Effect.void,
        get getConfigOptions() {
          return Effect.sync(() => [modelOption()]);
        },
        getModeState: Effect.undefined,
        configOptionChanges: Stream.empty,
        setSessionModel: () => Effect.succeed({}),
        setConfigOption: () => Effect.succeed({ configOptions: [modelOption()] }),
        prompt: () =>
          Effect.sync(() => {
            prompts++;
          }).pipe(Effect.as({ stopReason: "end_turn" as const })),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Effect.void) },
    ) as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const adapter = yield* makeDevinAdapterV2({
      instanceId,
      selfInvocation: { command: "node", entrypoint: undefined },
      settings: {
        enabled: true,
        binaryPath: "",
        accountsDirectory: "",
        customModels: ["custom-model"],
      },
      environment: {},
      makeRuntime: () => Effect.succeed(fake),
    });
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "custom-model" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-swap"),
      modelSelection,
      runtimePolicy,
      isDelegatedHelper: true,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });

    // The pool moved this worker to an account whose live session does not offer the model.
    modelIds = ["small"];
    start.sessionSetupResult.models.availableModels = [{ modelId: "small", name: "small" }];
    const attempt = yield* runtime
      .startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      )
      .pipe(Effect.result);
    assert.isTrue(attempt._tag === "Failure");
    if (attempt._tag === "Failure") {
      assert.match(String(attempt.failure.cause), /did not accept the model/);
    }
    assert.equal(prompts, 0);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("keeps a deliberate manual custom model after the live select stops offering it", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("devin-fixture");
    const threadId = ThreadId.make("thread-devin-manual");
    let modelIds = ["small", "custom-model"];
    let prompts = 0;
    const prompted = yield* Deferred.make<void>();
    const modelOption = () => ({
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "small",
      options: modelIds.map((value) => ({ value, name: value })),
    });
    const start = {
      sessionId: "manual-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "manual-session",
        models: {
          currentModelId: "small",
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
        configOptions: [modelOption()],
      },
      modelConfigId: "model",
    };
    const fake = new Proxy(
      {
        start: () => Effect.succeed(start),
        getEvents: () => Stream.empty,
        drainEvents: Effect.void,
        get getConfigOptions() {
          return Effect.sync(() => [modelOption()]);
        },
        getModeState: Effect.undefined,
        configOptionChanges: Stream.empty,
        setSessionModel: () => Effect.succeed({}),
        setConfigOption: () => Effect.succeed({ configOptions: [modelOption()] }),
        prompt: () =>
          Effect.sync(() => {
            prompts++;
          }).pipe(
            Effect.andThen(Deferred.succeed(prompted, undefined)),
            Effect.as({ stopReason: "end_turn" as const }),
          ),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Effect.void) },
    ) as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const adapter = yield* makeDevinAdapterV2({
      instanceId,
      selfInvocation: { command: "node", entrypoint: undefined },
      settings: {
        enabled: true,
        binaryPath: "",
        accountsDirectory: "",
        customModels: ["custom-model"],
      },
      environment: {},
      makeRuntime: () => Effect.succeed(fake),
    });
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "custom-model" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-manual"),
      modelSelection,
      runtimePolicy,
      isDelegatedHelper: false,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });

    // The manual override remains the owner's choice even after the live account changes.
    modelIds = ["small"];
    start.sessionSetupResult.models.availableModels = [{ modelId: "small", name: "small" }];
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        modelSelection,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    yield* Deferred.await(prompted);
    assert.equal(prompts, 1);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
