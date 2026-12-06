import {
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isModelSelectionProviderEnabled } from "@t3tools/shared/serverSettings";
import * as Struct from "effect/Struct";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const SHARED_SERVER_SETTING_KEYS = [
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
  "textGenerationModelSelection",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ServerSettingsPatch>;

const SHARED_KEY_SET = new Set<string>(SHARED_SERVER_SETTING_KEYS);

export function splitSharedServerPatch(patch: ServerSettingsPatch): {
  sharedPatch: ServerSettingsPatch;
  localPatch: ServerSettingsPatch;
} {
  const sharedPatch: Record<string, unknown> = {};
  const localPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SHARED_KEY_SET.has(key)) {
      sharedPatch[key] = value;
    } else {
      localPatch[key] = value;
    }
  }
  return {
    sharedPatch: sharedPatch as ServerSettingsPatch,
    localPatch: localPatch as ServerSettingsPatch,
  };
}

export function filterSharedServerPatch(
  patch: ServerSettingsPatch,
  settings?: ServerSettings,
  sourceSettings = settings,
  targetIsSource = false,
): ServerSettingsPatch {
  const instanceId =
    patch.textGenerationModelSelection?.instanceId ??
    sourceSettings?.textGenerationModelSelection.instanceId;
  if (
    !targetIsSource &&
    patch.textGenerationModelSelection &&
    (!settings ||
      (instanceId !== undefined &&
        (sourceSettings?.providerInstances[instanceId]?.driver ?? instanceId) !==
          (settings.providerInstances[instanceId]?.driver ?? instanceId)) ||
      !isModelSelectionProviderEnabled(settings, {
        ...settings.textGenerationModelSelection,
        ...patch.textGenerationModelSelection,
      }))
  ) {
    patch = Struct.omit(patch, ["textGenerationModelSelection"]);
  }
  return settings ? patch : Struct.omit(patch, ["continueThreadsAfterServerUpdate"]);
}

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

/**
 * An instance's `config` names things that only exist on the machine that wrote it (`binaryPath`,
 * `commandPath`), and its credentials live in that machine's secret store. Both are left behind, so
 * a machine given an instance gets the provider itself and asks for its own sign-in.
 */
const isPortableEnvironmentVariable = (
  variable: ProviderInstanceEnvironmentVariable,
): variable is ProviderInstanceEnvironmentVariable & { readonly value: string } =>
  !variable.sensitive &&
  variable.valueRedacted !== true &&
  typeof variable.value === "string" &&
  // A plain value can still be a path this machine does not have, as `PATH` and `CODEX_HOME` are.
  !/[/\\]/.test(variable.value);

// An ACP registry instance is only the agent's registry id. Without
// the id the copy cannot start anything, and a `local` command lives only on the machine that has it.
const ACP_REGISTRY_DRIVER = "acpRegistry";

const portableAcpRegistryConfig = (config: unknown): Record<string, string> | undefined => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
  const { agentId, distribution, registryIconUrl, source } = config as Record<string, unknown>;
  if (typeof agentId !== "string" || agentId.trim() === "" || source === "local") return undefined;
  if (distribution === "local") return undefined;
  // `distribution` is left to default to `auto`: a pinned `binary` may not exist for the other platform.
  return { agentId, ...(typeof registryIconUrl === "string" ? { registryIconUrl } : {}) };
};

/** `undefined` when the instance cannot work anywhere but the machine that set it up. */
export function portableProviderInstance(
  instance: ProviderInstanceConfig,
): ProviderInstanceConfig | undefined {
  let config: Record<string, string> | undefined;
  if (instance.driver === ACP_REGISTRY_DRIVER) {
    config = portableAcpRegistryConfig(instance.config);
    if (config === undefined) return undefined;
  }
  const environment = (instance.environment ?? []).filter(isPortableEnvironmentVariable);
  return {
    driver: instance.driver,
    enabled: true,
    ...(instance.displayName === undefined ? {} : { displayName: instance.displayName }),
    ...(instance.accentColor === undefined ? {} : { accentColor: instance.accentColor }),
    ...(environment.length === 0 ? {} : { environment }),
    ...(config === undefined ? {} : { config }),
  };
}

// What is on the machine stays: only the switch changes, so its own paths and credentials survive.
const enableInPlace = (instance: ProviderInstanceConfig): ProviderInstanceConfig => ({
  ...instance,
  enabled: true,
});

// An instance that is not running is only kept that way on purpose when someone said so; anything
// else is the driver's own default, which the machines are meant to level out.
const switchedOffOnPurpose = (instance: ProviderInstanceConfig): boolean =>
  instance.enabled === false || providerInstanceConfigEnabledFlag(instance.config) === false;

export interface ProviderInstanceSyncEnvironment {
  readonly environmentId: EnvironmentId;
  readonly instances: ProviderInstanceConfigMap;
  readonly removedProviderInstanceIds?: ReadonlyArray<ProviderInstanceId>;
}

export interface ProviderInstanceSyncWrite {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}

/**
 * A provider switched on anywhere is added where it is missing, and switched on where it is only
 * off by default. Nothing is ever removed or switched off, and a machine that switched one off on
 * purpose keeps it off, so a copy another machine received can never overrule that.
 */
export function planProviderInstanceSync(
  environments: ReadonlyArray<ProviderInstanceSyncEnvironment>,
  writable: ReadonlySet<EnvironmentId> = new Set(
    environments.map(({ environmentId }) => environmentId),
  ),
): ReadonlyArray<ProviderInstanceSyncWrite> {
  // Holds the copy each machine would receive; an instance that cannot be copied is never a source.
  const switchedOn = new Map<ProviderInstanceId, ProviderInstanceConfig>();
  for (const { instances } of environments) {
    for (const [instanceId, instance] of Object.entries(instances) as Array<
      [ProviderInstanceId, ProviderInstanceConfig]
    >) {
      if (!resolveProviderInstanceEnabled(instance) || switchedOn.has(instanceId)) continue;
      const portable = portableProviderInstance(instance);
      if (portable !== undefined) switchedOn.set(instanceId, portable);
    }
  }

  return environments.flatMap(({ environmentId, instances, removedProviderInstanceIds }) => {
    if (!writable.has(environmentId)) return [];
    const removed = new Set(removedProviderInstanceIds);
    return [...switchedOn].flatMap(
      ([instanceId, source]): ReadonlyArray<ProviderInstanceSyncWrite> => {
        if (removed.has(instanceId)) return [];
        const local = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
        if (local === undefined) {
          return [{ environmentId, instanceId, instance: source }];
        }
        return resolveProviderInstanceEnabled(local) || switchedOffOnPurpose(local)
          ? []
          : [{ environmentId, instanceId, instance: enableInPlace(local) }];
      },
    );
  });
}
