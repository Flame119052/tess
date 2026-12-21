import {
  isProviderWorkspaceSnapshotCurrent,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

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

function needsRoutingWorkspace(provider: ServerProvider, model: string) {
  return (
    provider.driver === "opencode" ||
    provider.driver === "opendesign" ||
    provider.driver === "nexus" ||
    (provider.driver === "fx" && model === "default")
  );
}

export function routingChecksForSelections(
  providers: readonly ServerProvider[],
  selections: readonly ModelSelection[],
  cwd: string | undefined,
) {
  const groups = new Map<ModelSelection["instanceId"], Set<string>>();
  for (const { instanceId, model } of selections) {
    const group = groups.get(instanceId) ?? new Set<string>();
    group.add(model);
    groups.set(instanceId, group);
  }
  return Array.from(groups, ([instanceId, models]) => {
    const account = providers.find((candidate) => candidate.instanceId === instanceId);
    const routingModels = Array.from(models);
    const scoped = account && routingModels.some((model) => needsRoutingWorkspace(account, model));
    return { instanceId, routingModels, ...(scoped && cwd ? { cwd } : {}) };
  });
}

function routingProvider(
  provider: ServerProvider,
  selection: ModelSelection,
  cwd: string | undefined,
  now: number,
) {
  const needsWorkspace = needsRoutingWorkspace(provider, selection.model);
  if (!cwd) return needsWorkspace ? undefined : provider;
  const scoped = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  if (!needsWorkspace) {
    return scoped?.models ? { ...provider, models: scoped.models } : provider;
  }
  if (!scoped || scoped.modelsPending || !isProviderWorkspaceSnapshotCurrent(scoped, now))
    return undefined;
  if (provider.driver === "fx" && !scoped.runtimeDefaultModel) return undefined;
  return {
    ...provider,
    models: scoped.models ?? provider.models,
    ...(scoped.runtimeDefaultModel ? { runtimeDefaultModel: scoped.runtimeDefaultModel } : {}),
  };
}

function providerListsModel(provider: ServerProvider, model: string) {
  if (model === "default") {
    if (provider.driver === "pi" || provider.driver === "fx") {
      return (
        provider.models.find(
          (candidate) =>
            candidate.slug !== "default" && candidate.slug === provider.runtimeDefaultModel,
        )?.slug ?? null
      );
    }
    if (provider.driver === "muse" || provider.driver === "acpRegistry") {
      return (
        provider.models.find(
          (candidate) => candidate.isDefault && !candidate.isCustom && candidate.slug !== "default",
        )?.slug ?? null
      );
    }
  }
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
  if (
    !listed?.isCustom &&
    (hiddenModels?.includes(slug) || hiddenModels?.includes(selection.model))
  )
    return false;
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
  cwd?: string,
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
        routingProvider(provider, selection, cwd, now),
        selection,
        now,
        settings?.providerModelPreferences?.[selection.instanceId]?.hiddenModels,
      )
    );
  });
}
