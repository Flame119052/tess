import type { ServerProviderModel } from "@t3tools/contracts";

export interface MistralLiveCatalogMerge {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly liveModelSlugs: ReadonlySet<string>;
}

const sameModel = (base: ServerProviderModel, live: ServerProviderModel) =>
  base.slug === live.slug ||
  base.aliases?.includes(live.slug) === true ||
  live.aliases?.includes(base.slug) === true;

const withoutDefault = (model: ServerProviderModel): ServerProviderModel => {
  const { isDefault: _isDefault, ...rest } = model;
  return rest;
};

/**
 * Vibe's ACP model select is not its whole catalog: hosted models can exist only
 * in the local cache, and first-party models can appear under cache aliases.
 */
export function mergeMistralLiveCatalog(input: {
  readonly baseModels: ReadonlyArray<ServerProviderModel>;
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
}): MistralLiveCatalogMerge {
  const allBaseBuiltIn = input.baseModels.filter((model) => !model.isCustom);
  if (input.liveModels === undefined || input.liveModels.length === 0) {
    return { models: allBaseBuiltIn, liveModelSlugs: new Set() };
  }
  const baseBuiltIn = allBaseBuiltIn.filter((model) => model.slug !== "default");
  const liveBuiltIn = input.liveModels.filter((model) => !model.isCustom);
  const liveForBase = new Map<string, ServerProviderModel>();
  const unmatchedLive: ServerProviderModel[] = [];
  for (const live of liveBuiltIn) {
    const base = baseBuiltIn.find((candidate) => sameModel(candidate, live));
    if (base === undefined) {
      unmatchedLive.push(live);
    } else {
      const existing = liveForBase.get(base.slug);
      if (existing === undefined || (live.isDefault === true && existing.isDefault !== true)) {
        liveForBase.set(base.slug, live);
      }
    }
  }

  const hasLiveDefault = liveBuiltIn.some((model) => model.isDefault === true);
  const withDefault = (model: ServerProviderModel, isCurrent: boolean): ServerProviderModel => {
    if (!hasLiveDefault) return model;
    return isCurrent ? { ...model, isDefault: true } : withoutDefault(model);
  };
  const models = baseBuiltIn.map((base) => {
    const live = liveForBase.get(base.slug);
    if (live === undefined) return withDefault(base, false);
    const merged = {
      ...base,
      ...live,
      slug: base.slug,
      aliases: [...new Set([...(base.aliases ?? []), ...(live.aliases ?? [])])],
    };
    return withDefault(merged, live.isDefault === true);
  });
  return {
    models: [
      ...models,
      ...unmatchedLive.map((model) => withDefault(model, model.isDefault === true)),
    ],
    liveModelSlugs: new Set([...liveForBase.keys(), ...unmatchedLive.map((model) => model.slug)]),
  };
}
