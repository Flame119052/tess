import { OPENDESIGN_DRIVER_KIND, type ServerProviderModel } from "@t3tools/contracts";

export interface CatalogScope {
  readonly key: "nexus" | "opencode" | "opendesign";
  readonly providerIds: ReadonlySet<string>;
  readonly emptyMessage: string;
}

export const NEXUS_OPENCODE_PROVIDER_ID = "nexus-fireworks";

export const NEXUS_CATALOG_SCOPE: CatalogScope = {
  key: "nexus",
  providerIds: new Set([NEXUS_OPENCODE_PROVIDER_ID]),
  emptyMessage:
    "No Nexus models are listed for OpenCode on this machine yet. Sign in to Nexus on this machine, run `nexus opencode`, then refresh provider status.",
};

export const OPENCODE_CATALOG_SCOPE: CatalogScope = {
  key: "opencode",
  providerIds: new Set(["opencode", "opencode-go"]),
  emptyMessage:
    "OpenCode lists no models under its opencode or opencode-go providers on this machine yet. Connect one of those providers in OpenCode, then refresh provider status.",
};

export const OPEN_DESIGN_CATALOG_SCOPE: CatalogScope = {
  key: "opendesign",
  providerIds: new Set([String(OPENDESIGN_DRIVER_KIND)]),
  emptyMessage:
    "OpenDesign lists no models on this machine yet. Check the OpenDesign API key in Settings, then refresh provider status.",
};

const isValidModelId = (id: string): boolean => id.trim().length > 0;

export function isCatalogModelInScope(
  scope: CatalogScope,
  model: { readonly providerID: string; readonly id: string },
): boolean {
  return scope.providerIds.has(model.providerID) && isValidModelId(model.id);
}

export function filterCatalogModels<T extends { readonly providerID: string; readonly id: string }>(
  scope: CatalogScope,
  models: ReadonlyArray<T>,
): Array<T> {
  return models.filter((model) => isCatalogModelInScope(scope, model));
}

function providerIdOfModelSlug(slug: string): string | undefined {
  const slash = slug.indexOf("/");
  if (slash <= 0) return undefined;
  const modelId = slug.slice(slash + 1);
  return isValidModelId(modelId) && !modelId.startsWith("/") ? slug.slice(0, slash) : undefined;
}

export function isModelSlugInScope(scope: CatalogScope, slug: string | null | undefined): boolean {
  if (slug === null || slug === undefined) return false;
  const providerId = providerIdOfModelSlug(slug);
  return providerId !== undefined && scope.providerIds.has(providerId);
}

export function filterScopedModels(
  scope: CatalogScope,
  models: ReadonlyArray<ServerProviderModel>,
): Array<ServerProviderModel> {
  return models.filter((model) => isModelSlugInScope(scope, model.slug));
}

export interface CatalogScopedDraft {
  readonly status: string;
  readonly message?: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly workspaceModels?: ReadonlyArray<ServerProviderModel> | undefined;
}

export function scopeCatalogDraft<D extends CatalogScopedDraft>(scope: CatalogScope, draft: D): D {
  const models = filterScopedModels(scope, draft.models);
  const workspaceModels =
    draft.workspaceModels === undefined
      ? undefined
      : filterScopedModels(scope, draft.workspaceModels);
  const empty = draft.status === "ready" && models.length === 0;
  return {
    ...draft,
    models,
    ...(workspaceModels === undefined ? {} : { workspaceModels }),
    ...(empty ? { status: "warning", message: scope.emptyMessage } : {}),
  };
}
