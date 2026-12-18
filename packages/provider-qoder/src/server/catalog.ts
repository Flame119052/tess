import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type { QoderSettings } from "../settings.ts";
import {
  parseQoderAcpModelDescription,
  QODER_EFFORT_CONFIG_ID,
  QODER_MODEL_CONFIG_ID,
  qoderCreditRateFromAcp,
  qoderEffortCapabilities,
  stripQoderDefaultSuffix,
} from "./models.ts";

type SelectOption = Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>;

const selectChoices = (option: SelectOption) =>
  option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));

/**
 * The models a live Qoder session offers, from its `model` select (or the unstable
 * `models` state), with the rate and traits Qoder writes into each description. Effort
 * levels are known only for the session's current model.
 */
export function qoderModelsFromSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
  checkedAt: string,
): ReadonlyArray<ServerProviderModel> {
  const modelOption = configOptions.find(
    (option): option is SelectOption =>
      option.type === "select" &&
      (option.id === QODER_MODEL_CONFIG_ID || option.category === "model"),
  );
  const entries =
    modelOption !== undefined
      ? selectChoices(modelOption).map((choice) => ({
          id: choice.value,
          name: choice.name,
          description: choice.description,
        }))
      : (modelState?.availableModels ?? []).map((model) => ({
          id: model.modelId,
          name: model.name,
          description: model.description,
        }));
  const currentId = modelOption?.currentValue ?? modelState?.currentModelId;
  const effortOption = configOptions.find(
    (option): option is SelectOption =>
      option.type === "select" && option.id === QODER_EFFORT_CONFIG_ID,
  );
  const currentEfforts = effortOption
    ? selectChoices(effortOption).map((choice) => choice.value)
    : [];
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    const slug = entry.id.trim();
    if (slug.length === 0 || seen.has(slug)) return [];
    seen.add(slug);
    const traits = parseQoderAcpModelDescription(entry.description);
    const { name, isDefault } = stripQoderDefaultSuffix(entry.name || slug);
    const creditRate = qoderCreditRateFromAcp(traits, checkedAt);
    return [
      {
        slug,
        name: name || slug,
        isCustom: false,
        ...(isDefault ? { isDefault: true } : {}),
        ...(traits.isNew ? { badge: "new" as const } : {}),
        ...(creditRate === undefined ? {} : { creditRate }),
        capabilities:
          slug === currentId && effortOption !== undefined
            ? qoderEffortCapabilities(
                currentEfforts,
                typeof effortOption.currentValue === "string"
                  ? effortOption.currentValue
                  : undefined,
              )
            : createModelCapabilities({ optionDescriptors: [] }),
      } satisfies ServerProviderModel,
    ];
  });
}

const normalizeModelMatchKey = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "");

/** Keeps `base` order; a later source fills in rates and effort levels the earlier lacked. */
function mergeModels(
  base: ReadonlyArray<ServerProviderModel>,
  overlay: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  if (overlay.length === 0) return base;
  const bySlug = new Map(overlay.map((model) => [model.slug.toLowerCase(), model]));
  const byName = new Map<string, string>();
  for (const model of overlay) {
    const slugKey = model.slug.toLowerCase();
    const nameKey = normalizeModelMatchKey(model.name);
    if (nameKey && !byName.has(nameKey)) {
      byName.set(nameKey, slugKey);
    }
  }
  const overlayDefault = overlay.find((model) => model.isDefault === true)?.slug;
  const merged = base.map((model) => {
    if (model.isCustom) return model;
    const slugKey = model.slug.toLowerCase();
    let matchedKey = bySlug.has(slugKey) ? slugKey : undefined;
    if (matchedKey === undefined) {
      // `qodercli --list-models` prints display names (e.g. "GLM-5.4") while the SDK returns
      // internal model IDs (e.g. "gmodel_latest"). Match by normalized name to avoid duplicates.
      const nameKey =
        byName.get(normalizeModelMatchKey(model.slug)) ??
        byName.get(normalizeModelMatchKey(model.name));
      if (nameKey !== undefined && bySlug.has(nameKey)) {
        matchedKey = nameKey;
      }
    }
    const next = matchedKey === undefined ? undefined : bySlug.get(matchedKey);
    if (next === undefined || matchedKey === undefined) return model;
    bySlug.delete(matchedKey);
    const hasOptions = (next.capabilities?.optionDescriptors?.length ?? 0) > 0;
    return {
      ...model,
      ...next,
      capabilities: hasOptions ? next.capabilities : model.capabilities,
    };
  });
  const all = [...merged, ...bySlug.values()];
  return overlayDefault === undefined
    ? all
    : all.map((model) => {
        if (model.slug === overlayDefault || model.isDefault !== true) return model;
        const { isDefault: _isDefault, ...rest } = model;
        return rest;
      });
}

const catalogKey = (models: ReadonlyArray<ServerProviderModel>) =>
  JSON.stringify(
    models.map(({ creditRate, ...model }) => {
      if (creditRate === undefined) return model;
      const { checkedAt: _checkedAt, ...rate } = creditRate;
      return { ...model, rate };
    }),
  );

/**
 * Qoder's catalog as Tess learns it: `--list-models` names (in the status snapshot), live
 * session adverts, then the SDK's full catalog, each filling in the last.
 */
export const makeQoderModelCatalog = Effect.fn("QoderCatalog.make")(function* (
  settings: Pick<QoderSettings, "customModels">,
) {
  const learned = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
  const reported = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
  return {
    /** Whether the advert changed anything besides when it was read. */
    learnSession: (models: ReadonlyArray<ServerProviderModel>) =>
      Ref.modify(learned, (previous) => {
        const next = mergeModels(previous, models);
        return [catalogKey(next) !== catalogKey(previous), next] as const;
      }),
    reset: Ref.set(reported, []).pipe(Effect.andThen(Ref.set(learned, []))),
    setReported: (models: ReadonlyArray<ServerProviderModel>) =>
      models.length === 0 ? Effect.void : Ref.set(reported, models),
    apply: Effect.fnUntraced(function* (provider: ServerProvider) {
      if (!provider.enabled) return provider;
      const builtIn = provider.models.filter((model) => !model.isCustom);
      const models = mergeModels(
        mergeModels(builtIn, yield* Ref.get(learned)),
        yield* Ref.get(reported),
      );
      return {
        ...provider,
        models: providerModelsFromSettings(
          models,
          settings.customModels,
          createModelCapabilities({ optionDescriptors: [] }),
        ),
      };
    }),
  };
});
