import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type { QoderSettings } from "../settings.ts";
import {
  normalizeQoderModelMatchKey,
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

const modelMatchNameKey = (model: ServerProviderModel) =>
  normalizeQoderModelMatchKey(stripQoderDefaultSuffix(model.name).name || model.name);

const canonicalModelScore = (model: ServerProviderModel) => {
  let score = 0;
  if (model.slug !== model.name) score += 4;
  if (model.creditRate !== undefined) score += 2;
  if ((model.capabilities?.optionDescriptors?.length ?? 0) > 0) score += 1;
  if (model.slug === model.slug.toLowerCase()) score += 1;
  return score;
};

function mergeModelPair(
  existing: ServerProviderModel,
  candidate: ServerProviderModel,
): ServerProviderModel {
  const preferCandidate = canonicalModelScore(candidate) >= canonicalModelScore(existing);
  const primary = preferCandidate ? candidate : existing;
  const secondary = preferCandidate ? existing : candidate;
  const hasPrimaryOptions = (primary.capabilities?.optionDescriptors?.length ?? 0) > 0;
  const creditRate = primary.creditRate ?? secondary.creditRate;
  const badge = primary.badge ?? secondary.badge;
  const isDefault = primary.isDefault === true || secondary.isDefault === true;
  return {
    ...secondary,
    ...primary,
    ...(creditRate === undefined ? {} : { creditRate }),
    ...(badge === undefined ? {} : { badge }),
    ...(isDefault ? { isDefault: true } : {}),
    capabilities: hasPrimaryOptions ? primary.capabilities : secondary.capabilities,
  };
}

/**
 * Collapses duplicate non-custom entries (such as a cached `--list-models` display name like
 * `MiniMax-M4` alongside its canonical wire id `mmodel_latest`) into one public choice, keeping
 * the canonical wire slug and richest metadata.
 */
function dedupeModels(
  models: ReadonlyArray<ServerProviderModel>,
  preferredDefaultSlug?: string,
): ReadonlyArray<ServerProviderModel> {
  const result: Array<ServerProviderModel> = [];
  const indexBySlug = new Map<string, number>();
  const indexByKey = new Map<string, number>();

  const register = (model: ServerProviderModel, index: number) => {
    indexBySlug.set(model.slug.toLowerCase(), index);
    const slugKey = normalizeQoderModelMatchKey(
      stripQoderDefaultSuffix(model.slug).name || model.slug,
    );
    if (slugKey) indexByKey.set(slugKey, index);
    const nameKey = modelMatchNameKey(model);
    if (nameKey) indexByKey.set(nameKey, index);
  };

  for (const model of models) {
    if (model.isCustom) {
      result.push(model);
      continue;
    }
    const slugKey = normalizeQoderModelMatchKey(
      stripQoderDefaultSuffix(model.slug).name || model.slug,
    );
    const nameKey = modelMatchNameKey(model);
    const existingIndex =
      indexBySlug.get(model.slug.toLowerCase()) ??
      (nameKey ? indexByKey.get(nameKey) : undefined) ??
      (slugKey ? indexByKey.get(slugKey) : undefined);

    if (existingIndex === undefined) {
      const nextIndex = result.length;
      result.push(model);
      register(model, nextIndex);
      continue;
    }

    const existing = result[existingIndex]!;
    const merged = mergeModelPair(existing, model);
    result[existingIndex] = merged;
    register(existing, existingIndex);
    register(model, existingIndex);
    register(merged, existingIndex);
  }

  if (preferredDefaultSlug === undefined) return result;
  return result.map((model) => {
    if (model.slug === preferredDefaultSlug || model.isDefault !== true) return model;
    const { isDefault: _isDefault, ...rest } = model;
    return rest;
  });
}

/** Keeps `base` order; a later source fills in rates and effort levels the earlier lacked. */
function mergeModels(
  base: ReadonlyArray<ServerProviderModel>,
  overlay: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  if (overlay.length === 0) return dedupeModels(base);
  const overlayDefault = overlay.find((model) => model.isDefault === true)?.slug;
  return dedupeModels([...base, ...overlay], overlayDefault);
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
  const listed = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
  const learned = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
  const reported = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
  return {
    /** Whether the advert changed anything besides when it was read. */
    learnSession: (models: ReadonlyArray<ServerProviderModel>) =>
      Ref.modify(learned, (previous) => {
        const next = mergeModels(previous, models);
        return [catalogKey(next) !== catalogKey(previous), next] as const;
      }),
    reset: Ref.set(reported, []).pipe(
      Effect.andThen(Ref.set(learned, [])),
      Effect.andThen(Ref.set(listed, [])),
    ),
    setListed: (models: ReadonlyArray<ServerProviderModel>) =>
      models.length === 0 ? Effect.void : Ref.set(listed, models),
    setReported: (models: ReadonlyArray<ServerProviderModel>) =>
      models.length === 0 ? Effect.void : Ref.set(reported, models),
    apply: Effect.fnUntraced(function* (provider: ServerProvider) {
      if (!provider.enabled) return provider;
      const builtIn = provider.models.filter((model) => !model.isCustom);
      const retained = yield* Ref.get(listed);
      const base =
        provider.auth?.status === "unauthenticated"
          ? builtIn
          : retained.length > 0
            ? retained
            : builtIn;
      const models = mergeModels(
        mergeModels(base, yield* Ref.get(learned)),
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
