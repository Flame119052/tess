// oxlint-disable effecttsgo/node-builtin-import -- Reproduce native Vibe directory permissions and cache identities.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AcpRequestError } from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { mistralClient } from "../client.ts";
import {
  makeMistralFlavor,
  mistralPromptFailure,
  registerMistralAcpExtensions,
  withMistralPromptUsage,
  type MistralSessionOptionsUpdate,
} from "./adapter.ts";
import { MistralDriver } from "./driver.ts";
import {
  makeMistralLearnedModelOptionsStore,
  withMistralLearnedModelOptions,
} from "./learnedModelOptions.ts";
import { mergeMistralLiveCatalog } from "./liveCatalog.ts";
import { readMistralAccount, resolveVibeBinary } from "./local.ts";
import { makeMistralUsageLimitsReader } from "./mistralUsageLimits.ts";
import { mistralUsageReader } from "./mistralUsageScan.ts";
import type { LiveCatalog } from "./status.ts";

const layer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);
describe("Mistral Vibe driver", () => {
  it.effect(
    "publishes exhaustion from both ACP paths, not from cancellation or server retries",
    () =>
      Effect.gen(function* () {
        const limits = makeMistralUsageLimitsReader();
        const hooks = {
          onRateLimited: (detail: string) =>
            Effect.sync(() => {
              limits.onRateLimited(detail);
            }),
          onTurnSucceeded: Effect.sync(() => {
            limits.onTurnSucceeded();
          }),
        };
        const reported: string[] = [];
        for (const category of ["server_error", "rate_limited"]) {
          yield* registerMistralAcpExtensions(
            {
              runtime: {
                handleExtNotification: (method, schema, handle) => {
                  assert.equal(method, "_session/retrying");
                  return handle(
                    Schema.decodeUnknownSync(schema)({
                      sessionId: "test",
                      category,
                      detail: "Retry in 10 minutes",
                    }),
                  ).pipe(Effect.orDie);
                },
              },
              reportProviderRetry: ({ failure }) =>
                Effect.sync(() => {
                  reported.push(failure.class);
                }),
            },
            hooks.onRateLimited,
          );
          assert.equal(
            limits.current()?.windows[0]?.usedPercent,
            category === "rate_limited" ? 100 : undefined,
          );
        }
        assert.deepEqual(reported, ["transport_error", "usage_limit"]);
        const input = { prompt: [] };
        yield* withMistralPromptUsage(
          () => Effect.succeed({ stopReason: "cancelled" }),
          hooks,
        )(input);
        assert.equal(limits.current()?.windows[0]?.usedPercent, 100);
        yield* withMistralPromptUsage(
          () => Effect.succeed({ stopReason: "end_turn" }),
          hooks,
        )(input);
        assert.isUndefined(limits.current());
        const error = new AcpRequestError({ code: -31001, errorMessage: "Rate limit exceeded" });
        const result = yield* withMistralPromptUsage(
          () => Effect.fail(error),
          hooks,
        )(input).pipe(Effect.flip);
        assert.strictEqual(result, error);
        assert.equal(limits.current()?.windows[0]?.usedPercent, 100);
      }),
  );

  it("is opt-in, owns the registry id and classifies only Vibe's rate-limit error as exhaustion", () => {
    assert.deepEqual(MistralDriver.defaultConfig(), {
      enabled: false,
      binaryPath: "",
      apiKey: "",
      customModels: [],
    });
    assert.strictEqual(MistralDriver.usage, mistralUsageReader);
    assert.deepEqual(mistralClient.acpRegistryAgentIds, ["mistral-vibe"]);
    for (const [code, kind] of [
      [-31001, "usage_limit"],
      [-32603, "provider_error"],
    ] as const) {
      assert.equal(
        mistralPromptFailure(new AcpRequestError({ code, errorMessage: "Unavailable" })).class,
        kind,
      );
    }
  });

  it("resolves the newest executable for this platform and never uses another API key's plan", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-vibe-local-"));
    const env = { HOME: home, MISTRAL_API_KEY: "test-key" };
    try {
      const tool = (version: string) =>
        NodePath.join(home, ".t3/tools/mistral-vibe", version, "darwin-aarch64");
      const bin = "vibe-acp";
      const resolve = (override: string) => resolveVibeBinary(override, env, "darwin", "arm64");
      assert.equal(await resolve(""), "vibe-acp");
      for (const v of ["3.2.0", "3.11.0"]) {
        await NodeFSP.mkdir(tool(v), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(tool(v), bin), "", { mode: 0o755 });
      }
      assert.equal(await resolve(""), NodePath.join(tool("3.11.0"), bin));
      assert.equal(await resolve("~/custom"), NodePath.join(home, "custom"));
      await NodeFSP.mkdir(NodePath.join(home, ".vibe"));
      const principal = NodeCrypto.createHash("sha256")
        .update(env.MISTRAL_API_KEY)
        .digest("hex")
        .slice(0, 32);
      const entry = (plan_name: string, stored_at_timestamp: number) => ({
        stored_at_timestamp,
        payload: { plan_name, has_paid_vibe_entitlement: true },
      });
      await NodeFSP.writeFile(
        NodePath.join(home, ".vibe/whoami_cache.json"),
        JSON.stringify({ [principal]: entry("EDU", 1), unrelated: entry("Other", 2) }),
      );
      assert.equal((await readMistralAccount(env)).plan, "EDU");
      assert.isUndefined((await readMistralAccount({ ...env, MISTRAL_API_KEY: "different" })).plan);
    } finally {
      await NodeFSP.rm(home, { recursive: true });
    }
  });

  it.effect("maps advertised commands, skills and live models", () =>
    Effect.gen(function* () {
      const updates: LiveCatalog[] = [];
      const flavor = makeMistralFlavor(
        MistralDriver.defaultConfig(),
        {},
        {
          onRateLimited: () => Effect.void,
          onTurnSucceeded: Effect.void,
          onCatalog: (update) =>
            Effect.sync(() => {
              updates.push(update);
            }),
        },
      );
      yield* flavor.onAvailableCommandsUpdate!([
        { name: "$review", description: "Review" },
        { name: "compact", description: "Compact" },
      ]);
      yield* flavor.onSessionConfigurationUpdate!([], undefined, {
        availableModels: [{ modelId: "codestral", name: "Codestral" }],
        currentModelId: "codestral",
      });
      assert.equal(updates[0]?.skills?.[0]?.path, "acp://skill/review");
      assert.equal(updates[0]?.slashCommands?.[0]?.name, "compact");
      assert.equal(updates[1]?.models?.[0]?.slug, "codestral");
      assert.isTrue(flavor.capabilities.tools.supportsMcpTools);
    }),
  );

  it.effect("keeps live thinking options model-specific and shares mode options", () =>
    Effect.gen(function* () {
      const updates: LiveCatalog[] = [];
      const sessionOptions: MistralSessionOptionsUpdate[] = [];
      const flavor = makeMistralFlavor(
        MistralDriver.defaultConfig(),
        {},
        {
          onRateLimited: () => Effect.void,
          onTurnSucceeded: Effect.void,
          onCatalog: (update) =>
            Effect.sync(() => {
              updates.push(update);
            }),
          onSessionOptions: (update) =>
            Effect.sync(() => {
              sessionOptions.push(update);
            }),
        },
      );
      yield* flavor.onSessionConfigurationUpdate!(
        [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "mistral-large-4-0",
            options: [
              { value: "mistral-large-4-0", name: "Mistral Large" },
              { value: "mistral-medium-latest", name: "Mistral Medium" },
            ],
          },
          {
            id: "thinking",
            name: "Thinking",
            category: "thinking",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "low" },
              { value: "high", name: "high" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "build",
            options: [
              { value: "build", name: "Build" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
        undefined,
        undefined,
      );
      assert.equal(sessionOptions[0]?.currentModelId, "mistral-large-4-0");
      assert.deepEqual(
        sessionOptions[0]?.modelOptions.map((option) => [option.id, option.role]),
        [["thinking", "reasoning"]],
      );
      assert.deepEqual(
        sessionOptions[0]?.sharedOptions.map((option) => [option.id, option.role]),
        [["mode", "mode"]],
      );
      assert.deepEqual(
        updates[0]?.models?.map((model) => [
          model.slug,
          (model.capabilities?.optionDescriptors ?? []).map((option) => option.id),
        ]),
        [
          ["mistral-large-4-0", ["mode", "thinking"]],
          ["mistral-medium-latest", ["mode"]],
        ],
      );
    }),
  );

  it.effect("keeps the current model visible when the model select omits it", () =>
    Effect.gen(function* () {
      const updates: LiveCatalog[] = [];
      const flavor = makeMistralFlavor(
        MistralDriver.defaultConfig(),
        {},
        {
          onRateLimited: () => Effect.void,
          onTurnSucceeded: Effect.void,
          onCatalog: (update) =>
            Effect.sync(() => {
              updates.push(update);
            }),
        },
      );
      yield* flavor.onSessionConfigurationUpdate!(
        [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "deepseek-v4-1-flash-1017",
            options: [{ value: "mistral-large-4-0", name: "Mistral Large" }],
          },
          {
            id: "thinking",
            name: "Thinking",
            category: "thinking",
            type: "select",
            currentValue: "high",
            options: [
              { value: "off", name: "off" },
              { value: "high", name: "high" },
              { value: "max", name: "max" },
            ],
          },
        ],
        undefined,
        undefined,
      );
      const deepseek = updates[0]?.models?.find(
        (model) => model.slug === "deepseek-v4-1-flash-1017",
      );
      assert.isTrue(deepseek?.isDefault);
      assert.deepEqual(
        (deepseek?.capabilities?.optionDescriptors ?? []).map((option) => option.id),
        ["thinking"],
      );
    }),
  );

  it("merges live, learned, and cached reasoning levels for the model they describe", () => {
    const mode = {
      id: "mode",
      label: "Mode",
      type: "select",
      options: [
        { id: "build", label: "Build" },
        { id: "plan", label: "Plan" },
      ],
      role: "mode",
    } satisfies ProviderOptionDescriptor;
    const thinking = (levels: ReadonlyArray<string>): ProviderOptionDescriptor => ({
      id: "thinking",
      label: "Thinking",
      type: "select",
      options: levels.map((level) => ({ id: level, label: level })),
      role: "reasoning",
    });
    const model = (
      slug: string,
      optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
      aliases?: ReadonlyArray<string>,
    ): ServerProviderModel => ({
      slug,
      name: slug,
      ...(aliases ? { aliases } : {}),
      isCustom: false,
      capabilities: { optionDescriptors: [...optionDescriptors] },
    });
    const merged = withMistralLearnedModelOptions({
      models: [
        model("mistral-large-4-0", [mode, thinking(["low", "high"])]),
        model("mistral-medium-latest", [mode]),
        model("codestral-latest", [mode]),
      ],
      fallbackModels: [
        model("mistral-large-4-0", [thinking(["low", "medium", "high"])]),
        model("mistral-medium-latest", [thinking(["low", "medium"])], ["mistral-medium-3.5"]),
        model("codestral-latest", [thinking(["off", "high"])]),
      ],
      sharedOptions: [mode],
      learned: new Map([
        ["mistral-large-4-0", [thinking(["max"])]],
        ["mistral-medium-3.5", [thinking(["none", "high"])]],
      ]),
      liveModelSlugs: new Set(["mistral-large-4-0", "mistral-medium-latest", "codestral-latest"]),
    });
    const reasoningLevels = Object.fromEntries(
      merged.map((entry) => [
        entry.slug,
        (entry.capabilities?.optionDescriptors ?? []).flatMap((option) =>
          option.type === "select" && option.role === "reasoning"
            ? option.options.map((choice) => choice.id)
            : [],
        ),
      ]),
    );
    assert.deepEqual(reasoningLevels, {
      "mistral-large-4-0": ["low", "high"],
      "mistral-medium-latest": ["none", "high"],
      "codestral-latest": ["off", "high"],
    });
    assert.deepEqual(merged[1]?.aliases, ["mistral-medium-3.5"]);
    assert.isTrue(
      merged.every((entry) =>
        (entry.capabilities?.optionDescriptors ?? []).some((option) => option.id === "mode"),
      ),
    );
  });

  it("keeps cache-only models beside the live catalog and reconciles aliases", () => {
    const thinking = {
      id: "thinking",
      label: "Thinking",
      type: "select",
      options: [{ id: "high", label: "high" }],
      role: "reasoning",
    } satisfies ProviderOptionDescriptor;
    const liveThinking = {
      ...thinking,
      options: [{ id: "low", label: "low" }],
    } satisfies ProviderOptionDescriptor;
    const model = (
      slug: string,
      optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
      isDefault?: boolean,
    ): ServerProviderModel => ({
      slug,
      name: slug,
      isCustom: false,
      ...(isDefault === undefined ? {} : { isDefault }),
      capabilities: { optionDescriptors: [...optionDescriptors] },
    });
    const baseModels = [
      model("mistral-large-4-0", [thinking]),
      {
        ...model("mistral-medium-latest", [thinking], true),
        aliases: ["mistral-medium-3.5"],
      },
      model("deepseek-v4-1-flash-1017", [thinking]),
    ];
    const mergedCatalog = mergeMistralLiveCatalog({
      baseModels,
      liveModels: [
        model("mistral-large-4-0", [liveThinking]),
        model("mistral-medium-3.5", [liveThinking]),
        { ...model("mistral-medium-latest", [liveThinking]), isDefault: true },
      ],
    });
    assert.deepEqual(
      mergedCatalog.models.map((entry) => entry.slug),
      ["mistral-large-4-0", "mistral-medium-latest", "deepseek-v4-1-flash-1017"],
    );
    assert.deepEqual([...mergedCatalog.liveModelSlugs].sort(), [
      "mistral-large-4-0",
      "mistral-medium-latest",
    ]);
    assert.deepEqual(
      mergedCatalog.models.map((entry) =>
        (entry.capabilities?.optionDescriptors ?? []).flatMap((option) =>
          option.type === "select" ? option.options.map((choice) => choice.id) : [],
        ),
      ),
      [["low"], ["low"], ["high"]],
    );
    assert.isUndefined(mergedCatalog.models[0]?.isDefault);
    assert.isTrue(mergedCatalog.models[1]?.isDefault);
    assert.deepEqual(mergedCatalog.models[1]?.aliases, ["mistral-medium-3.5"]);

    const withoutLive = mergeMistralLiveCatalog({
      baseModels: [...baseModels, { ...model("custom-vibe", []), isCustom: true }],
      liveModels: undefined,
    });
    assert.deepEqual(
      withoutLive.models.map((entry) => entry.slug),
      ["mistral-large-4-0", "mistral-medium-latest", "deepseek-v4-1-flash-1017"],
    );
    const customCapabilities = { optionDescriptors: [thinking] };
    const withCustom = providerModelsFromSettings(
      withoutLive.models,
      ["custom-vibe"],
      customCapabilities,
    );
    assert.deepEqual(withCustom.find((entry) => entry.slug === "custom-vibe")?.capabilities, {
      optionDescriptors: [thinking],
    });

    const replacesSyntheticDefault = mergeMistralLiveCatalog({
      baseModels: [model("default", [])],
      liveModels: [model("mistral-large-4-0", [liveThinking])],
    });
    assert.deepEqual(
      replacesSyntheticDefault.models.map((entry) => entry.slug),
      ["mistral-large-4-0"],
    );

    // Vibe lists one model under an alias and refuses the catalog id behind it, so offering
    // both leaves a selectable row that fails the moment it is chosen.
    const shadowedAlias = mergeMistralLiveCatalog({
      baseModels: [
        model("zai-glm-5-3-flash", [thinking]),
        { ...model("zai-glm-5-3-flash-vibe-free", [thinking]), aliases: ["zai-glm-5-3-flash"] },
        model("mistral-large-4-0", [thinking]),
      ],
      liveModels: [
        model("zai-glm-5-3-flash", [liveThinking]),
        model("mistral-large-4-0", [liveThinking]),
      ],
    });
    assert.deepEqual(
      shadowedAlias.models.map((entry) => entry.slug),
      ["zai-glm-5-3-flash", "mistral-large-4-0"],
    );
  });
});

it.layer(layer)("Mistral status", (it) => {
  it.effect(
    "reports the cached plan and models without a login, and asks Vibe for its plan usage",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-vibe-probe-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true })),
        );
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.writeFile(
              NodePath.join(home, "whoami_cache.json"),
              JSON.stringify({
                "oidc:fixture": {
                  stored_at_timestamp: 1,
                  payload: { plan_name: "EDU", has_paid_vibe_entitlement: true },
                },
              }),
            ),
            NodeFSP.writeFile(
              NodePath.join(home, "model_catalog_cache.json"),
              JSON.stringify({
                "oidc:fixture": {
                  stored_at_timestamp: 1,
                  payload: {
                    models: [
                      {
                        id: "mistral-medium-latest",
                        label: "Mistral Medium",
                        parameters: { reasoning: ["none", "high"] },
                      },
                    ],
                  },
                },
              }),
            ),
          ]),
        );
        const args: string[][] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) args.push(command.args.map(String));
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make("vibe-acp 3.1.4\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* MistralDriver.create({
          instanceId: ProviderInstanceId.make("mistral-test"),
          displayName: undefined,
          config: MistralDriver.defaultConfig(),
          environment: [],
          enabled: true,
        }).pipe(
          Effect.provideService(HostProcess.Environment, { VIBE_HOME: home, HOME: home }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const snapshot = yield* instance.snapshot.refresh;
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.version, "3.1.4");
        assert.equal(snapshot.usageLimits?.plan, "EDU");
        // The stub agent answers no ACP exchange, so the plan read has nothing to report.
        assert.equal(snapshot.usageLimits?.unavailable?.reason, "probeFailed");
        assert.equal(snapshot.models[0]?.slug, "mistral-medium-latest");
        assert.deepEqual(snapshot.models[0]?.capabilities?.optionDescriptors, [
          {
            id: "thinking",
            label: "Thinking",
            type: "select",
            options: [
              { id: "off", label: "Off" },
              { id: "high", label: "High" },
            ],
            role: "reasoning",
          },
        ]);
        // `--version` for the status probe, and an argless ACP exchange for the plan reading.
        assert.isTrue(args.some((a) => a.length === 1 && a[0] === "--version"));
        assert.isTrue(args.some((a) => a.length === 0));
        assert.isTrue(
          args.every((a) => a.length === 0 || (a.length === 1 && a[0] === "--version")),
        );
      }),
  );

  it.effect("persists learned shared and per-model options under the provider cache", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const mode = {
        id: "mode",
        label: "Mode",
        type: "select",
        options: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
        currentValue: "build",
        role: "mode",
      } satisfies ProviderOptionDescriptor;
      const thinking = {
        id: "thinking",
        label: "Thinking",
        type: "select",
        options: [
          { id: "none", label: "none" },
          { id: "high", label: "high" },
        ],
        currentValue: "high",
        role: "reasoning",
      } satisfies ProviderOptionDescriptor;
      const input = {
        cacheDir: host.paths.providerStatusCacheDir,
        instanceId: ProviderInstanceId.make("mistral-store"),
        settings: { binaryPath: "", apiKey: "" },
      };
      const store = yield* makeMistralLearnedModelOptionsStore(input);
      yield* store.learnShared([mode]);
      yield* store.learn("mistral-medium-latest", [thinking], "live");
      yield* store.setVersion("3.1.4");
      const filePath = NodePath.join(
        host.paths.providerStatusCacheDir,
        "mistral-model-options-mistral-store.json",
      );
      const contents = yield* Effect.promise(() => NodeFSP.readFile(filePath, "utf8"));
      assert.isTrue(contents.includes('"version":"3.1.4"'));
      assert.isTrue(contents.includes("mistral-medium-latest"));
      const reloaded = yield* makeMistralLearnedModelOptionsStore(input);
      yield* reloaded.setVersion("3.1.4");
      const state = yield* reloaded.get;
      assert.deepEqual(state.sharedOptions, [mode]);
      assert.deepEqual(state.models.get("mistral-medium-latest"), [thinking]);
    }),
  );
});
