import {
  DEFAULT_TESS_RUNTIME_CONFIG,
  ProviderDriverKind,
  ProviderInstanceId,
  TESS_DEFAULT_SUBSCRIPTION_MODEL,
  type TessRuntimeBrainProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";

const HAIKU = TESS_DEFAULT_SUBSCRIPTION_MODEL;

const providerModel = (
  id: string,
  overrides: Partial<{
    readonly name: string;
    readonly isDefault: boolean;
    readonly isCustom: boolean;
    readonly isLegacy: boolean;
    readonly supportsTextGeneration: boolean;
  }> = {},
) => ({
  slug: id,
  name: overrides.name ?? id,
  isDefault: overrides.isDefault,
  isCustom: overrides.isCustom ?? false,
  isLegacy: overrides.isLegacy,
  supportsTextGeneration: overrides.supportsTextGeneration,
});

const makeInstance = (input: {
  readonly instanceId: string;
  readonly driverKind?: string;
  readonly enabled?: boolean;
  readonly supported?: boolean;
  readonly displayName?: string;
  readonly models?: ReadonlyArray<ReturnType<typeof providerModel>>;
}): ProviderInstance =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driverKind: ProviderDriverKind.make(input.driverKind ?? "claudeAgent"),
    displayName: undefined,
    enabled: input.enabled ?? true,
    tess: input.supported === false ? undefined : {},
    snapshot: {
      getSnapshot: Effect.succeed({
        displayName: input.displayName ?? input.instanceId,
        models: input.models ?? [],
      }),
    },
  }) as unknown as ProviderInstance;

const layerRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });

const layerBrain = (input: {
  readonly instances: ReadonlyArray<ProviderInstance>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
}) =>
  TessBrainService.layer.pipe(
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provide(layerRegistry(input.instances)),
    Layer.provide(
      Layer.mock(TessSubscriptionAdapter.TessSubscriptionAdapter)({
        warmSessions: Effect.succeed([
          {
            sessionId: "default",
            providerInstanceId: "old-instance",
            model: "old-model",
            warmedAt: "2026-01-01T00:00:00.000Z",
            promptHash: "hash",
            turns: 0,
          },
        ]),
        closeSession: (sessionId) =>
          input.closedSessions === undefined
            ? Effect.succeed(true)
            : Ref.update(input.closedSessions, (closed) => [...closed, sessionId]).pipe(
                Effect.as(true),
              ),
      }),
    ),
  );

const providerChoice = (
  instanceId: string,
  models: ReadonlyArray<{
    readonly id: string;
    readonly isDefault?: boolean;
    readonly isCustom?: boolean;
    readonly isLegacy?: boolean;
  }>,
  overrides: Partial<TessRuntimeBrainProvider> = {},
): TessRuntimeBrainProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driverKind: "claudeAgent",
  displayName: instanceId,
  enabled: true,
  supported: true,
  detail: null,
  models: models.map((model) => ({
    id: model.id,
    name: model.id,
    isDefault: model.isDefault ?? false,
    isCustom: model.isCustom ?? false,
    isLegacy: model.isLegacy ?? false,
  })),
  ...overrides,
});

describe("selectTessBrainProvider", () => {
  it("prefers Claude Haiku 5.5 even when another supported provider comes first", () => {
    const selected = TessBrainService.selectTessBrainProvider([
      providerChoice("codex-main", [{ id: "gpt-5.3-codex-spark" }]),
      providerChoice("claude-main", [{ id: "claude-sonnet-5-5" }, { id: HAIKU }]),
    ]);

    expect(selected?.provider.instanceId).toBe("claude-main");
    expect(selected?.model).toBe(HAIKU);
  });

  it("uses an explicitly requested model to pick the provider that offers it", () => {
    const selected = TessBrainService.selectTessBrainProvider(
      [
        providerChoice("claude-main", [{ id: HAIKU }]),
        providerChoice("codex-main", [{ id: "spark" }]),
      ],
      "",
      "spark",
    );

    expect(selected?.provider.instanceId).toBe("codex-main");
    expect(selected?.model).toBe("spark");
  });

  it("does not select a provider with no usable models", () => {
    const selected = TessBrainService.selectTessBrainProvider([providerChoice("claude-main", [])]);

    expect(selected).toBeUndefined();
  });
});

describe("TessBrainService", () => {
  const claude = makeInstance({
    instanceId: "claude-main",
    displayName: "Claude",
    models: [
      providerModel("claude-sonnet-5-5", { isDefault: true }),
      providerModel(HAIKU),
      providerModel("embedding-only", { supportsTextGeneration: false }),
    ],
  });
  const unsupported = makeInstance({
    instanceId: "cursor-main",
    driverKind: "cursor",
    supported: false,
    models: [providerModel("cursor-fast")],
  });

  it.effect(
    "resolves a blank subscription brain to Claude Haiku and explains unsupported providers",
    () =>
      Effect.gen(function* () {
        const brain = yield* TessBrainService.TessBrainService;
        const catalog = yield* brain.catalog;

        expect(catalog.brain).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: HAIKU,
          automatic: true,
        });
        const claudeChoice = catalog.providers.find(
          (provider) => provider.instanceId === "claude-main",
        );
        expect(claudeChoice?.models.map((model) => model.id)).toEqual(["claude-sonnet-5-5", HAIKU]);
        const cursorChoice = catalog.providers.find(
          (provider) => provider.instanceId === "cursor-main",
        );
        expect(cursorChoice?.supported).toBe(false);
        expect(cursorChoice?.detail).toContain("not supported for Tess");
      }).pipe(
        Effect.provide(
          layerBrain({
            instances: [unsupported, claude],
            settings: {
              tessRuntime: {
                ...DEFAULT_TESS_RUNTIME_CONFIG,
                providerMode: "subscription-cli",
              },
            },
          }),
        ),
      ),
  );

  it.effect("migrates a completely blank legacy OpenAI default onto a connected subscription", () =>
    Effect.gen(function* () {
      const brain = yield* TessBrainService.TessBrainService;
      const catalog = yield* brain.catalog;

      expect(catalog.brain.providerMode).toBe("subscription-cli");
      expect(catalog.brain.providerInstanceId).toBe("claude-main");
      expect(catalog.brain.model).toBe(HAIKU);
      expect(catalog.brain.automatic).toBe(true);
    }).pipe(
      Effect.provide(
        layerBrain({
          instances: [claude],
          settings: {
            tessRuntime: {
              ...DEFAULT_TESS_RUNTIME_CONFIG,
              providerMode: "openai-compatible",
            },
          },
        }),
      ),
    ),
  );

  it.effect("saves an explicit brain, closes warm subscription sessions, and can switch back", () =>
    Effect.gen(function* () {
      const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerBrain({
        instances: [claude],
        closedSessions,
        settings: {
          tessRuntime: {
            ...DEFAULT_TESS_RUNTIME_CONFIG,
            providerMode: "subscription-cli",
          },
        },
      });
      yield* Effect.gen(function* () {
        const brain = yield* TessBrainService.TessBrainService;
        const selected = yield* brain.setBrain({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: "claude-sonnet-5-5",
        });
        expect(selected.brain).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: "claude-sonnet-5-5",
          automatic: false,
        });

        const api = yield* brain.setBrain({
          providerMode: "openai-compatible",
          model: "api-test-model",
        });
        expect(api.brain).toEqual({
          providerMode: "openai-compatible",
          providerInstanceId: "",
          model: "api-test-model",
          automatic: false,
        });
      }).pipe(Effect.provide(layer));

      expect(yield* Ref.get(closedSessions)).toEqual(["default", "default"]);
    }),
  );

  it.effect(
    "keeps an automatic brain automatic instead of pinning the provider it resolved once",
    () =>
      Effect.gen(function* () {
        const brain = yield* TessBrainService.TessBrainService;
        const selected = yield* brain.setBrain({ providerMode: "subscription-cli" });
        expect(selected.brain).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: HAIKU,
          automatic: true,
        });

        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((service) => service.getSettings),
        );
        expect(settings.tessRuntime.subscriptionProviderInstanceId).toBe("");
        expect(settings.tessRuntime.subscriptionModel).toBe("");
      }).pipe(
        Effect.provide(
          layerBrain({
            instances: [claude],
            settings: {
              tessRuntime: {
                ...DEFAULT_TESS_RUNTIME_CONFIG,
                providerMode: "subscription-cli",
              },
            },
          }),
        ),
      ),
  );

  it.effect("keeps an explicit non-Haiku brain stable across resolution", () =>
    Effect.gen(function* () {
      const brain = yield* TessBrainService.TessBrainService;
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.flatMap((service) => service.getSettings),
      );

      const first = yield* brain.resolveConfig(settings.tessRuntime);
      const second = yield* brain.resolveConfig(first);
      expect(first.subscriptionProviderInstanceId).toBe("claude-main");
      expect(first.subscriptionModel).toBe("claude-sonnet-5-5");
      expect(second.subscriptionProviderInstanceId).toBe("claude-main");
      expect(second.subscriptionModel).toBe("claude-sonnet-5-5");
      expect((yield* brain.catalog).brain.automatic).toBe(false);
    }).pipe(
      Effect.provide(
        layerBrain({
          instances: [claude],
          settings: {
            tessRuntime: {
              ...DEFAULT_TESS_RUNTIME_CONFIG,
              providerMode: "subscription-cli",
              subscriptionProviderInstanceId: "claude-main",
              subscriptionModel: "claude-sonnet-5-5",
            },
          },
        }),
      ),
    ),
  );

  it.effect("lists and saves a non-Claude connected provider brain", () =>
    Effect.gen(function* () {
      const codex = makeInstance({
        instanceId: "codex-main",
        driverKind: "codex",
        displayName: "Codex",
        models: [providerModel("gpt-5.3-codex-spark"), providerModel("gpt-5.3-codex")],
      });
      yield* Effect.gen(function* () {
        const brain = yield* TessBrainService.TessBrainService;
        const before = yield* brain.catalog;
        expect(
          before.providers
            .find((provider) => provider.instanceId === "codex-main")
            ?.models.map((model) => model.id),
        ).toEqual(["gpt-5.3-codex-spark", "gpt-5.3-codex"]);

        const selected = yield* brain.setBrain({
          providerMode: "subscription-cli",
          providerInstanceId: "codex-main",
          model: "gpt-5.3-codex",
        });
        expect(selected.brain).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "codex-main",
          model: "gpt-5.3-codex",
          automatic: false,
        });
      }).pipe(
        Effect.provide(
          layerBrain({
            instances: [claude, codex],
            settings: {
              tessRuntime: {
                ...DEFAULT_TESS_RUNTIME_CONFIG,
                providerMode: "subscription-cli",
              },
            },
          }),
        ),
      );
    }),
  );

  it.effect("refuses a model the selected provider does not offer", () =>
    Effect.gen(function* () {
      const brain = yield* TessBrainService.TessBrainService;
      const error = yield* brain
        .setBrain({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: "not-a-claude-model",
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(TessBrainService.TessBrainError);
      expect(error.code).toBe("model_unavailable");
      expect(error.detail).toContain("not-a-claude-model");
    }).pipe(
      Effect.provide(
        layerBrain({
          instances: [claude],
          settings: {
            tessRuntime: {
              ...DEFAULT_TESS_RUNTIME_CONFIG,
              providerMode: "subscription-cli",
            },
          },
        }),
      ),
    ),
  );

  it.effect("falls roles back to the brain and lets one role use a free OpenCode model", () =>
    Effect.gen(function* () {
      const opencode = makeInstance({
        instanceId: "opencode-main",
        driverKind: "opencode",
        supported: false,
        displayName: "OpenCode",
        models: [providerModel("opencode/deepseek-v4.1-flash-free")],
      });
      yield* Effect.gen(function* () {
        const brain = yield* TessBrainService.TessBrainService;
        const before = yield* brain.catalog;
        expect(before.roleModels.brain).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: HAIKU,
          inherited: false,
        });
        expect(before.roleModels.dreaming).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: HAIKU,
          inherited: true,
        });

        const selected = yield* brain.setRoleModel({
          role: "selfImprovementScout",
          selection: {
            instanceId: ProviderInstanceId.make("opencode-main"),
            model: "opencode/deepseek-v4.1-flash-free",
          },
        });
        expect(selected.roleModels.selfImprovementScout).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "opencode-main",
          model: "opencode/deepseek-v4.1-flash-free",
          inherited: false,
        });
        expect(selected.roleModels.evalJudge.inherited).toBe(true);
        expect(selected.roleModels.evalJudge.model).toBe(HAIKU);

        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((service) => service.getSettings),
        );
        expect(settings.tessRuntime.roleModels.selfImprovementScout).toEqual({
          instanceId: ProviderInstanceId.make("opencode-main"),
          model: "opencode/deepseek-v4.1-flash-free",
        });

        const cleared = yield* brain.setRoleModel({
          role: "selfImprovementScout",
          selection: null,
        });
        expect(cleared.roleModels.selfImprovementScout).toEqual({
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: HAIKU,
          inherited: true,
        });
        const clearedSettings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((service) => service.getSettings),
        );
        expect(clearedSettings.tessRuntime.roleModels.selfImprovementScout).toBeNull();
      }).pipe(
        Effect.provide(
          layerBrain({
            instances: [claude, opencode],
            settings: {
              tessRuntime: {
                ...DEFAULT_TESS_RUNTIME_CONFIG,
                providerMode: "subscription-cli",
                roleModels: {
                  dreaming: null,
                  selfImprovementScout: null,
                  selfImprovementResearcher: null,
                  selfImprovementReviewer: null,
                  evalJudge: null,
                },
              },
            },
          }),
        ),
      );
    }),
  );

  it.effect("refuses a role model the selected provider does not offer", () =>
    Effect.gen(function* () {
      const brain = yield* TessBrainService.TessBrainService;
      const error = yield* brain
        .setRoleModel({
          role: "evalJudge",
          selection: {
            instanceId: ProviderInstanceId.make("claude-main"),
            model: "not-a-claude-model",
          },
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(TessBrainService.TessBrainError);
      expect(error.code).toBe("model_unavailable");
    }).pipe(
      Effect.provide(
        layerBrain({
          instances: [claude],
          settings: {
            tessRuntime: {
              ...DEFAULT_TESS_RUNTIME_CONFIG,
              providerMode: "subscription-cli",
            },
          },
        }),
      ),
    ),
  );
});
