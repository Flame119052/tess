import {
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  resolveProviderInstanceSyncToLinkedMachines,
  SHARED_SERVER_SETTING_KEYS,
  ModelSelection,
  mergeSharedSettingRevision,
  type SharedSettingRevision,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isModelSelectionProviderEnabled } from "@t3tools/shared/serverSettings";
import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { sameData } from "./sameData.ts";

const SHARED_KEY_SET = new Set<string>(SHARED_SERVER_SETTING_KEYS);
const isModelSelection = Schema.is(ModelSelection);

export type { SharedSettingRevision } from "@t3tools/contracts";

export interface SharedSettingsReplaySnapshot {
  readonly patch: ServerSettingsPatch;
  readonly revisions: Readonly<
    Partial<Record<(typeof SHARED_SERVER_SETTING_KEYS)[number], SharedSettingRevision>>
  >;
}

export function planSharedSettingsReplay(
  source: SharedSettingsReplaySnapshot,
  target: SharedSettingsReplaySnapshot,
): ServerSettingsPatch {
  const patch: Record<string, unknown> = {};
  for (const key of SHARED_SERVER_SETTING_KEYS) {
    const revision = source.revisions[key];
    if (revision === undefined || !Object.hasOwn(source.patch, key)) continue;
    const previous = target.revisions[key];
    if (previous !== undefined) {
      const previousValue = Object.hasOwn(target.patch, key)
        ? target.patch[key]
        : source.patch[key];
      const baseline = mergeSharedSettingRevision(previous, previousValue, previous, previousValue);
      const merged = mergeSharedSettingRevision(
        revision,
        source.patch[key],
        previous,
        previousValue,
      );
      if (merged === null || sameData(merged, baseline)) continue;
    }
    patch[key] = source.patch[key];
  }
  return patch as ServerSettingsPatch;
}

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

export function filterSharedServerReplay(
  patch: ServerSettingsPatch,
  revisions: Readonly<Record<string, SharedSettingRevision>>,
  target: ServerSettings,
  source: ServerSettings,
): ServerSettingsPatch {
  const filtered = filterSharedServerPatch(patch, target, source);
  if (!filtered.textGenerationModelSelection) return filtered;
  const rivals = revisions.textGenerationModelSelection?.rivals ?? [];
  if (
    rivals.some(
      (rival) =>
        !isModelSelection(rival.value) ||
        !filterSharedServerPatch({ textGenerationModelSelection: rival.value }, target, source)
          .textGenerationModelSelection,
    )
  ) {
    return Struct.omit(filtered, ["textGenerationModelSelection"]);
  }
  return filtered;
}

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

/**
 * `config` paths and credentials stay home; only safe discovery metadata travels.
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
  // Sending end of the opt-out: an instance its owner kept off linked machines is never a source,
  // whatever fleet configuration applies.
  if (!resolveProviderInstanceSyncToLinkedMachines(instance)) return undefined;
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
  /** This machine's own roster: array known (`[]` explicitly empty), missing/`null` unknown. */
  readonly homeEnvironmentIds?: ReadonlyArray<EnvironmentId> | null;
  /**
   * Drivers this machine is not known to be missing. With no homes nothing installs a
   * missing CLI, so the legacy mesh adds or switches on only these; `null` waits for the
   * machine's report, omitted skips the check. Home sync installs CLIs, so it ignores this.
   */
  readonly runnableDrivers?: ReadonlySet<ProviderDriverKind> | null;
}

export interface ProviderInstanceSyncWrite {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}

export interface ProviderInstanceSyncOptions {
  /** Primary's roster if present/known; `null` blocks all, `undefined` is no primary policy. */
  readonly primaryHomeEnvironmentIds?: ReadonlyArray<EnvironmentId> | null | undefined;
}

// The registry agent an ACP instance runs, when its config names one. Two instances with different
// agents are different identities that happen to share an id, never copies of each other.
const acpRegistryAgentId = (instance: ProviderInstanceConfig): string | undefined => {
  if (instance.driver !== ACP_REGISTRY_DRIVER) return undefined;
  if (
    instance.config === null ||
    typeof instance.config !== "object" ||
    Array.isArray(instance.config)
  ) {
    return undefined;
  }
  const agentId = (instance.config as { readonly agentId?: unknown }).agentId;
  return typeof agentId === "string" && agentId.trim() !== "" ? agentId : undefined;
};

/**
 * Both own rosters must be known and list the source (plus a known non-empty primary);
 * all-explicitly-empty is legacy, missing/`null` is unknown. Order is the recipient's.
 */
export function planProviderInstanceSync(
  environments: ReadonlyArray<ProviderInstanceSyncEnvironment>,
  writable: ReadonlySet<EnvironmentId> = new Set(
    environments.map(({ environmentId }) => environmentId),
  ),
  options: ProviderInstanceSyncOptions = {},
): ReadonlyArray<ProviderInstanceSyncWrite> {
  const primaryRoster = options.primaryHomeEnvironmentIds;
  if (primaryRoster === null) return [];

  const legacy =
    environments.length > 0 &&
    (primaryRoster === undefined || primaryRoster.length === 0) &&
    environments.every(
      ({ homeEnvironmentIds }) =>
        Array.isArray(homeEnvironmentIds) && homeEnvironmentIds.length === 0,
    );

  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const primaryAllows = (environmentId: EnvironmentId): boolean =>
    primaryRoster === undefined ||
    primaryRoster.length === 0 ||
    primaryRoster.includes(environmentId);

  // The copies one source would send, in its own instance order. An instance that cannot be
  // copied (or whose owner opted out of sending) is never a source.
  const portableFrom = (
    environment: ProviderInstanceSyncEnvironment,
  ): Array<[ProviderInstanceId, ProviderInstanceConfig]> =>
    (
      Object.entries(environment.instances) as Array<[ProviderInstanceId, ProviderInstanceConfig]>
    ).flatMap(([instanceId, instance]): Array<[ProviderInstanceId, ProviderInstanceConfig]> => {
      if (!resolveProviderInstanceEnabled(instance)) return [];
      const portable = portableProviderInstance(instance);
      return portable === undefined ? [] : [[instanceId, portable]];
    });

  return environments.flatMap(
    ({ environmentId, instances, removedProviderInstanceIds, runnableDrivers }) => {
      if (!writable.has(environmentId)) return [];
      const runnable = legacy ? runnableDrivers : undefined;
      if (runnable === null) return [];
      const recipientRoster = byId.get(environmentId)!.homeEnvironmentIds;
      // Source preference is the receiving machine's order, not the fleet's.
      const sources: ReadonlyArray<ProviderInstanceSyncEnvironment> = legacy
        ? environments
        : recipientRoster == null
          ? []
          : [...new Set(recipientRoster)].flatMap((sourceId) => {
              const source = byId.get(sourceId);
              if (source === undefined) return [];
              const sourceRoster = source.homeEnvironmentIds;
              return sourceRoster != null &&
                sourceRoster.includes(sourceId) &&
                primaryAllows(sourceId)
                ? [source]
                : [];
            });

      const candidates = new Map<ProviderInstanceId, Array<ProviderInstanceConfig>>();
      for (const source of sources) {
        for (const [instanceId, portable] of portableFrom(source)) {
          const list = candidates.get(instanceId);
          if (list === undefined) candidates.set(instanceId, [portable]);
          else list.push(portable);
        }
      }

      const removed = new Set(removedProviderInstanceIds);
      return [...candidates].flatMap(
        ([instanceId, copies]): ReadonlyArray<ProviderInstanceSyncWrite> => {
          if (removed.has(instanceId)) return [];
          const local = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
          const first = copies[0]!;
          const driver = local?.driver ?? first.driver;
          if (runnable !== undefined && !runnable.has(driver)) return [];
          if (local === undefined) {
            return [{ environmentId, instanceId, instance: first }];
          }
          // Receiving end of the opt-out: leave the copy alone, whichever source is preferred.
          if (!resolveProviderInstanceSyncToLinkedMachines(local)) return [];
          if (resolveProviderInstanceEnabled(local) || switchedOffOnPurpose(local)) return [];
          // First preferred copy with exact identity: same driver, and for ACP two equal
          // defined agentIds — one missing on either side is not a match.
          const compatible = copies.find((source) => {
            if (local.driver !== source.driver) return false;
            if (local.driver !== ACP_REGISTRY_DRIVER) return true;
            const localAgentId = acpRegistryAgentId(local);
            return localAgentId !== undefined && localAgentId === acpRegistryAgentId(source);
          });
          return compatible === undefined
            ? []
            : [{ environmentId, instanceId, instance: enableInPlace(local) }];
        },
      );
    },
  );
}
