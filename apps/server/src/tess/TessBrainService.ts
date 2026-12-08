import {
  isSecretReference,
  resolveTessRuntimeRoleModel,
  runtimeDriverKindLabel,
  TESS_DEFAULT_SUBSCRIPTION_MODEL,
  type TessRuntimeBrain,
  type TessRuntimeBrainCatalog,
  type TessRuntimeBrainProvider,
  type TessRuntimeBrainSelection,
  type TessRuntimeConfig,
  type TessRuntimeRoleModelOverrideRole,
  type TessRuntimeRoleModelOverridesPatch,
  type TessRuntimeRoleModelSelection,
  type TessRuntimeSetRoleModelRequest,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";

export class TessBrainError extends Schema.TaggedError<
  TessBrainError,
  { readonly brand: unique symbol }
>()("TessBrainError", {
  code: Schema.Literals([
    "catalog_failed",
    "settings_failed",
    "provider_unknown",
    "provider_disabled",
    "provider_unsupported",
    "model_unavailable",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const modelChoices = (models: ReadonlyArray<ServerProviderModel>) =>
  models
    .filter((model) => model.supportsTextGeneration !== false)
    .map((model) => ({
      id: model.slug,
      name: model.name,
      isDefault: model.isDefault === true,
      isCustom: model.isCustom,
      isLegacy: model.isLegacy === true,
    }));

const chooseModel = (
  provider: Pick<TessRuntimeBrainProvider, "models">,
  requested = "",
): string | undefined => {
  if (requested.length > 0) {
    return provider.models.some((model) => model.id === requested) ? requested : undefined;
  }
  if (provider.models.some((model) => model.id === TESS_DEFAULT_SUBSCRIPTION_MODEL)) {
    return TESS_DEFAULT_SUBSCRIPTION_MODEL;
  }
  return (
    provider.models.find((model) => model.isDefault && !model.isLegacy)?.id ??
    provider.models.find((model) => !model.isCustom && !model.isLegacy)?.id ??
    provider.models[0]?.id
  );
};

const singleRolePatch = (
  role: TessRuntimeRoleModelOverrideRole,
  selection: TessRuntimeRoleModelSelection | null,
): TessRuntimeRoleModelOverridesPatch => {
  switch (role) {
    case "dreaming":
      return { dreaming: selection };
    case "selfImprovementScout":
      return { selfImprovementScout: selection };
    case "selfImprovementResearcher":
      return { selfImprovementResearcher: selection };
    case "selfImprovementReviewer":
      return { selfImprovementReviewer: selection };
    case "evalJudge":
      return { evalJudge: selection };
  }
};

/** Picks the connected subscription brain: Claude Haiku 5.5 when any supported provider offers it. */
export function selectTessBrainProvider(
  providers: ReadonlyArray<TessRuntimeBrainProvider>,
  requestedInstanceId = "",
  requestedModel = "",
): { readonly provider: TessRuntimeBrainProvider; readonly model: string } | undefined {
  const usable = providers.filter(
    (provider) => provider.enabled && provider.supported && provider.models.length > 0,
  );
  if (requestedInstanceId.length > 0) {
    const provider = usable.find((candidate) => candidate.instanceId === requestedInstanceId);
    if (provider === undefined) return undefined;
    const model = chooseModel(provider, requestedModel);
    return model === undefined ? undefined : { provider, model };
  }
  if (requestedModel.length > 0) {
    for (const provider of usable) {
      if (provider.models.some((model) => model.id === requestedModel)) {
        return { provider, model: requestedModel };
      }
    }
  }
  for (const provider of usable) {
    const model = chooseModel(provider);
    if (model === TESS_DEFAULT_SUBSCRIPTION_MODEL) return { provider, model };
  }
  for (const provider of usable) {
    const model = chooseModel(provider);
    if (model !== undefined) return { provider, model };
  }
  return undefined;
}

// Older Tess settings materialized the API mode before subscription mode existed. A completely
// blank API configuration was never a real choice, so it follows the new subscription default.
function usesSubscriptionSelection(config: TessRuntimeConfig): boolean {
  if (config.providerMode === "subscription-cli") return true;
  if (config.providerMode !== "openai-compatible") return false;
  const hasApiKey =
    isSecretReference(config.apiKey) ||
    (typeof config.apiKey === "string" && config.apiKey.trim().length > 0);
  return (
    !hasApiKey &&
    config.baseUrl.trim().length === 0 &&
    config.model.trim().length === 0 &&
    config.fastModel.trim().length === 0
  );
}

export class TessBrainService extends Context.Service<
  TessBrainService,
  {
    readonly catalog: Effect.Effect<TessRuntimeBrainCatalog, TessBrainError>;
    readonly setBrain: (
      selection: TessRuntimeBrainSelection,
    ) => Effect.Effect<TessRuntimeBrainCatalog, TessBrainError>;
    readonly setRoleModel: (
      request: TessRuntimeSetRoleModelRequest,
    ) => Effect.Effect<TessRuntimeBrainCatalog, TessBrainError>;
    readonly resolveConfig: (
      config: TessRuntimeConfig,
    ) => Effect.Effect<TessRuntimeConfig, TessBrainError>;
  }
>()("t3/tess/TessBrainService") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const subscription = yield* TessSubscriptionAdapter.TessSubscriptionAdapter;

  const providers = Effect.fn("TessBrainService.providers")(function* () {
    const instances = yield* registry.listInstances;
    return yield* Effect.forEach(
      instances,
      (instance) =>
        Effect.gen(function* () {
          const snapshot = yield* instance.snapshot.getSnapshot.pipe(Effect.option);
          const supported = instance.tess !== undefined;
          const choices =
            instance.enabled && snapshot._tag === "Some" ? modelChoices(snapshot.value.models) : [];
          return {
            instanceId: instance.instanceId,
            driverKind: instance.driverKind,
            driverLabel: runtimeDriverKindLabel(instance.driverKind),
            displayName:
              instance.displayName ??
              (snapshot._tag === "Some" ? snapshot.value.displayName : undefined) ??
              null,
            enabled: instance.enabled,
            supported,
            detail: !supported
              ? `The provider "${instance.driverKind}" is not supported for Tess voice turns.`
              : !instance.enabled
                ? "This provider instance is disabled."
                : choices.length === 0
                  ? "This provider has not reported a text-generation model Tess can use."
                  : null,
            models: choices,
          } satisfies TessRuntimeBrainProvider;
        }),
      { concurrency: "unbounded" },
    );
  });

  const readConfig = Effect.fn("TessBrainService.readConfig")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TessBrainError({
            code: "settings_failed",
            detail: "Could not read Tess brain settings.",
            cause,
          }),
      ),
    );
    return settings.tessRuntime;
  });

  const brainFor = (config: TessRuntimeConfig, automatic: boolean): TessRuntimeBrain => ({
    providerMode: config.providerMode,
    providerInstanceId:
      config.providerMode === "subscription-cli"
        ? config.subscriptionProviderInstanceId.trim()
        : "",
    model:
      config.providerMode === "subscription-cli"
        ? config.subscriptionModel.trim()
        : config.model.trim(),
    automatic,
  });

  const resolveConfig: (
    config: TessRuntimeConfig,
  ) => Effect.Effect<TessRuntimeConfig, TessBrainError> = Effect.fn(
    "TessBrainService.resolveConfig",
  )(function* (config: TessRuntimeConfig) {
    if (!usesSubscriptionSelection(config)) return config;
    const selected = selectTessBrainProvider(
      yield* providers(),
      config.subscriptionProviderInstanceId.trim(),
      config.subscriptionModel.trim(),
    );
    if (selected === undefined) return config;
    return {
      ...config,
      providerMode: "subscription-cli" as const,
      subscriptionProviderInstanceId: selected.provider.instanceId,
      subscriptionModel: selected.model,
    };
  });

  const roleModelsFor = (config: TessRuntimeConfig) => ({
    brain: resolveTessRuntimeRoleModel(config, "brain"),
    dreaming: resolveTessRuntimeRoleModel(config, "dreaming"),
    selfImprovementScout: resolveTessRuntimeRoleModel(config, "selfImprovementScout"),
    selfImprovementResearcher: resolveTessRuntimeRoleModel(config, "selfImprovementResearcher"),
    selfImprovementReviewer: resolveTessRuntimeRoleModel(config, "selfImprovementReviewer"),
    evalJudge: resolveTessRuntimeRoleModel(config, "evalJudge"),
  });

  const catalogWith = (config: TessRuntimeConfig, all: ReadonlyArray<TessRuntimeBrainProvider>) => {
    const selected = usesSubscriptionSelection(config)
      ? selectTessBrainProvider(
          all,
          config.subscriptionProviderInstanceId.trim(),
          config.subscriptionModel.trim(),
        )
      : undefined;
    const resolved: TessRuntimeConfig =
      selected === undefined
        ? config
        : {
            ...config,
            providerMode: "subscription-cli",
            subscriptionProviderInstanceId: selected.provider.instanceId,
            subscriptionModel: selected.model,
          };
    return {
      brain: brainFor(
        resolved,
        usesSubscriptionSelection(config) &&
          config.subscriptionProviderInstanceId.trim().length === 0,
      ),
      roleModels: roleModelsFor(resolved),
      providers: all,
    } satisfies TessRuntimeBrainCatalog;
  };

  const catalog = Effect.gen(function* () {
    return catalogWith(yield* readConfig(), yield* providers());
  }).pipe(Effect.withSpan("TessBrainService.catalog"));

  const setBrain: (
    selection: TessRuntimeBrainSelection,
  ) => Effect.Effect<TessRuntimeBrainCatalog, TessBrainError> = Effect.fn(
    "TessBrainService.setBrain",
  )(function* (selection: TessRuntimeBrainSelection) {
    const patch: {
      providerMode: typeof selection.providerMode;
      subscriptionProviderInstanceId?: string;
      subscriptionModel?: string;
      model?: string;
    } = { providerMode: selection.providerMode };
    if (selection.providerMode === "subscription-cli") {
      const all = yield* providers();
      const instanceId = selection.providerInstanceId?.trim() ?? "";
      const requestedModel = selection.model?.trim() ?? "";
      if (instanceId.length > 0) {
        const provider = all.find((candidate) => candidate.instanceId === instanceId);
        if (provider === undefined) {
          return yield* new TessBrainError({
            code: "provider_unknown",
            detail: `No connected provider instance is named "${instanceId}".`,
          });
        }
        if (!provider.enabled) {
          return yield* new TessBrainError({
            code: "provider_disabled",
            detail: `The provider instance "${instanceId}" is disabled.`,
          });
        }
        if (!provider.supported) {
          return yield* new TessBrainError({
            code: "provider_unsupported",
            detail:
              provider.detail ?? `The provider instance "${instanceId}" is not supported for Tess.`,
          });
        }
        const model = chooseModel(provider, requestedModel);
        if (model === undefined) {
          return yield* new TessBrainError({
            code: provider.models.length === 0 ? "provider_unsupported" : "model_unavailable",
            detail:
              provider.models.length === 0
                ? (provider.detail ??
                  `The provider instance "${instanceId}" has no model Tess can use.`)
                : `"${requestedModel}" is not a model of the provider instance "${instanceId}".`,
          });
        }
        patch.subscriptionProviderInstanceId = provider.instanceId;
        patch.subscriptionModel = model;
      } else {
        const selected = selectTessBrainProvider(all, "", requestedModel);
        if (selected === undefined) {
          return yield* new TessBrainError({
            code: requestedModel.length === 0 ? "provider_unknown" : "model_unavailable",
            detail:
              requestedModel.length === 0
                ? "No connected provider can run Tess subscription turns."
                : `No connected provider that supports Tess offers "${requestedModel}".`,
          });
        }
        // No instance means the owner chose Automatic: save only their model constraint, so a
        // later Claude/Codex connection can still change which provider wins.
        patch.subscriptionProviderInstanceId = "";
        patch.subscriptionModel = requestedModel;
      }
    } else if (selection.model !== undefined) {
      patch.model = selection.model.trim();
    }
    yield* settingsService.updateSettings({ tessRuntime: patch }).pipe(
      Effect.mapError(
        (cause) =>
          new TessBrainError({
            code: "settings_failed",
            detail: "Could not save Tess brain settings.",
            cause,
          }),
      ),
    );
    const warm = yield* subscription.warmSessions;
    yield* Effect.forEach(warm, (entry) => subscription.closeSession(entry.sessionId), {
      discard: true,
    });
    return yield* catalog;
  });

  const validateRoleSelection = Effect.fn("TessBrainService.validateRoleSelection")(function* (
    selection: TessRuntimeRoleModelSelection,
  ) {
    const instanceId = selection.instanceId;
    const model = selection.model;
    const provider = (yield* providers()).find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* new TessBrainError({
        code: "provider_unknown",
        detail: `No connected provider instance is named "${instanceId}".`,
      });
    }
    if (!provider.enabled) {
      return yield* new TessBrainError({
        code: "provider_disabled",
        detail: `The provider instance "${instanceId}" is disabled.`,
      });
    }
    if (!provider.models.some((candidate) => candidate.id === model)) {
      return yield* new TessBrainError({
        code: "model_unavailable",
        detail: `"${model}" is not a model of the provider instance "${instanceId}".`,
      });
    }
    return selection;
  });

  const setRoleModel: (
    request: TessRuntimeSetRoleModelRequest,
  ) => Effect.Effect<TessRuntimeBrainCatalog, TessBrainError> = Effect.fn(
    "TessBrainService.setRoleModel",
  )(function* (request: TessRuntimeSetRoleModelRequest) {
    const selection =
      request.selection === null ? null : yield* validateRoleSelection(request.selection);
    yield* settingsService
      .updateSettings({
        tessRuntime: { roleModels: singleRolePatch(request.role, selection) },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TessBrainError({
              code: "settings_failed",
              detail: "Could not save Tess role model settings.",
              cause,
            }),
        ),
      );
    return yield* catalog;
  });

  return TessBrainService.of({ catalog, setBrain, setRoleModel, resolveConfig });
});

export const layer = Layer.effect(TessBrainService, make);

/** Runtime unit tests keep their explicit configs; brain discovery has its own focused tests. */
export const layerTest = Layer.succeed(
  TessBrainService,
  TessBrainService.of({
    catalog: Effect.fail(
      new TessBrainError({ code: "catalog_failed", detail: "Tess brain catalog is not wired." }),
    ),
    setBrain: Effect.fn("TessBrainService.setBrain")(() =>
      Effect.fail(
        new TessBrainError({
          code: "settings_failed",
          detail: "Tess brain settings are not wired.",
        }),
      ),
    ),
    setRoleModel: Effect.fn("TessBrainService.setRoleModel")(() =>
      Effect.fail(
        new TessBrainError({
          code: "settings_failed",
          detail: "Tess role model settings are not wired.",
        }),
      ),
    ),
    resolveConfig: (config: TessRuntimeConfig): Effect.Effect<TessRuntimeConfig, TessBrainError> =>
      Effect.succeed(config),
  }),
);
