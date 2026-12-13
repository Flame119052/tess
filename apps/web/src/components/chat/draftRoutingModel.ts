import {
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { isRuntimeModelDefaultAlias } from "../../providerModels";

type RoutingSettings = Pick<
  ServerSettings,
  "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
>;

export function providerCanRoute(
  provider: ServerProvider,
  settings: RoutingSettings | undefined,
  projectId: ProjectId | null,
) {
  return (
    (settings
      ? resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
      : provider.enabled) &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

// Only a provider that hands the choice to the runtime can use a default with no catalog.
function providerListsModel(provider: ServerProvider, model: string) {
  if (isRuntimeModelDefaultAlias(provider.driver, model)) return model;
  if (
    model === "default" &&
    DEFAULT_MODEL_BY_PROVIDER[provider.driver] === model &&
    (provider.driver === "pi" || provider.models.length > 0)
  )
    return model;
  return resolveSelectableModel(provider.driver, model, provider.models);
}

/** Whether a draft's chosen model can be sent to this provider instance as chosen. */
export function providerCanRunSelection(
  provider: ServerProvider | undefined,
  selection: ModelSelection,
  now: number = Date.now(),
  hiddenModels?: readonly string[],
) {
  if (!provider || provider.instanceId !== selection.instanceId) return false;
  const slug = providerListsModel(provider, selection.model);
  if (slug === null) return false;
  const listed = provider.models.find((model) => model.slug === slug);
  if (!listed?.isCustom && hiddenModels?.includes(slug)) return false;
  const subProvider = listed?.subProvider
    ? provider.subProviders?.find((entry) => entry.name === listed.subProvider)
    : undefined;
  if (subProvider?.unavailableReason !== undefined) return false;
  return exhaustedUsageWindow(provider, now, slug) === undefined;
}

/** Every chosen model must run on the machine's matching provider instance. */
export function machineCanRunSelections(
  providers: ReadonlyArray<ServerProvider> | undefined,
  selections: ReadonlyArray<ModelSelection>,
  settings: RoutingSettings | undefined,
  projectId: ProjectId | null,
  sourceProviders?: readonly ServerProvider[],
) {
  const now = Date.now();
  return selections.every((selection) => {
    const provider = providers?.find((entry) => entry.instanceId === selection.instanceId);
    const source = sourceProviders?.find((entry) => entry.instanceId === selection.instanceId);
    return (
      provider !== undefined &&
      (!source || provider.driver === source.driver) &&
      providerCanRoute(provider, settings, projectId) &&
      providerCanRunSelection(
        provider,
        selection,
        now,
        settings?.providerModelPreferences?.[selection.instanceId]?.hiddenModels,
      )
    );
  });
}
