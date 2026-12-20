import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type ProviderCredentialSyncStatusItem,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  providerAccountLabel as providerOverviewLabel,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { openDesignNeedsKey } from "@t3tools/shared/usageLimitsCopy";

import { providerClients } from "./providerDriverMeta";
import type { ProviderSharingState } from "./providerSharing";
import { resolveProviderSharing } from "./providerSharing";
import { getProviderStatusKey } from "./providerStatus";

export interface ProviderOverviewMachineInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly providers: readonly ServerProvider[];
  readonly instances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly removedInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly credentialSync?: ReadonlyArray<ProviderCredentialSyncStatusItem>;
}

export type ProviderAccountState =
  | "ready"
  | "signedOut"
  | "notInstalled"
  | "error"
  | "warning"
  | "disabled"
  | "checking";

export interface ProviderOverviewAccount {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly email: string | undefined;
  readonly state: ProviderAccountState;
  /** Turned on and either set up here or installed; only these count toward readiness and problems. */
  readonly active: boolean;
  readonly message: string | undefined;
  readonly syncExcluded: boolean;
  readonly sharing: ProviderSharingState;
  readonly sharingReason: string | undefined;
  readonly syncedFrom: string | undefined;
  readonly syncedAt: string | undefined;
  readonly provider: ServerProvider | undefined;
}

export interface ProviderOverviewMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: "connected" | "offline" | "notPresent";
  readonly accounts: readonly ProviderOverviewAccount[];
}

type ProviderProblemKind = "error" | "signedOut" | "notInstalled" | "warning" | "offline";

export interface ProviderOverviewProblem {
  readonly kind: ProviderProblemKind;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId | null;
  readonly driver: ProviderDriverKind;
  readonly message: string | undefined;
}

interface ProviderUsageWindow {
  readonly label: string;
  readonly remainingPercent: number;
}

export interface ProviderOverviewSharing {
  /** Machines with a signed-in account ready to send its sign-in elsewhere. */
  readonly sources: readonly string[];
  /** Machines that need a local sign-in before they can share. */
  readonly signInNeeded: readonly string[];
  /** Machines where the CLI still needs installing. */
  readonly installNeeded: readonly string[];
  /** Machines where copying to other machines is turned off. */
  readonly localOnly: readonly string[];
}

export interface ProviderOverviewGroup {
  readonly key: string;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly machines: readonly ProviderOverviewMachine[];
  /** Machines other than the home that hold this provider when the home does not. */
  readonly onlyOn: readonly ProviderOverviewMachine[];
  /** Machines where at least one account is turned on. */
  readonly activeMachines: number;
  /** Active machines where an account is ready to run. */
  readonly readyMachines: number;
  readonly problem: ProviderOverviewProblem | null;
  readonly otherProblems: number;
  readonly usage: ProviderUsageWindow | null;
  readonly sharing: ProviderOverviewSharing;
}

export interface UnusedProvider {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly hasDefaultInstance: boolean;
}

export { providerOverviewLabel };

const PROBLEM_ORDER: readonly ProviderProblemKind[] = [
  "error",
  "signedOut",
  "notInstalled",
  "warning",
  "offline",
];

function accountState(
  provider: ServerProvider | undefined,
  enabled: boolean,
): ProviderAccountState {
  if (!enabled) return "disabled";
  if (provider === undefined) return "checking";
  if (!provider.enabled) return "disabled";
  if (!provider.installed) return "notInstalled";
  if (provider.auth.status === "unauthenticated") return "signedOut";
  const status = getProviderStatusKey(provider);
  if (status === "error") return "error";
  if (status === "warning") return "warning";
  return "ready";
}

function configString(config: unknown, key: string): string | undefined {
  if (config === null || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function groupKey(driver: ProviderDriverKind, instanceId: string, config: unknown): string {
  if (driver !== "acpRegistry") return driver;
  return `acpRegistry:${configString(config, "agentId") ?? instanceId}`;
}

function driverLabel(driver: ProviderDriverKind): string {
  return providerClients.get(driver)?.label ?? String(driver);
}

interface AccountSeed {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly provider: ServerProvider | undefined;
  readonly syncStatus: ProviderCredentialSyncStatusItem | undefined;
}

function machineSeeds(machine: ProviderOverviewMachineInput): AccountSeed[] {
  const seeds = new Map<string, AccountSeed>();
  const syncByInstance = new Map(
    (machine.credentialSync ?? []).map((item) => [String(item.instanceId), item]),
  );
  for (const provider of machine.providers) {
    const instance = machine.instances[provider.instanceId];
    seeds.set(provider.instanceId, {
      instanceId: provider.instanceId,
      driver: provider.driver,
      instance: instance?.driver === provider.driver ? instance : undefined,
      provider,
      syncStatus: syncByInstance.get(String(provider.instanceId)),
    });
  }
  for (const [rawId, instance] of Object.entries(machine.instances)) {
    if (seeds.has(rawId)) continue;
    seeds.set(rawId, {
      instanceId: ProviderInstanceId.make(rawId),
      driver: instance.driver,
      instance,
      provider: undefined,
      syncStatus: syncByInstance.get(rawId),
    });
  }
  return [...seeds.values()];
}

// Most drivers default to on, so a default account counts only once it is set up or installed.
function seedInUse(seed: AccountSeed): boolean {
  if (seed.instance !== undefined) return true;
  return seed.provider?.enabled === true && seed.provider.installed;
}

function toAccount(environmentId: EnvironmentId, seed: AccountSeed): ProviderOverviewAccount {
  const enabled = seed.instance
    ? resolveProviderInstanceEnabled(seed.instance)
    : (seed.provider?.enabled ?? false);
  const rawName =
    seed.instance?.displayName?.trim() ||
    (seed.provider
      ? resolveProviderInstanceDisplayName(seed.provider)
      : seed.instanceId === defaultInstanceIdForDriver(seed.driver)
        ? driverLabel(seed.driver)
        : String(seed.instanceId));
  const label = providerOverviewLabel(rawName);
  const state: ProviderAccountState =
    !seed.provider?.enabled && openDesignNeedsKey(seed.instance)
      ? "signedOut"
      : accountState(seed.provider, enabled);
  const sharing = resolveProviderSharing({
    state,
    syncToLinkedMachines: seed.instance?.syncToLinkedMachines,
    syncStatus: seed.syncStatus,
  });
  return {
    environmentId,
    instanceId: seed.instanceId,
    driver: seed.driver,
    label,
    email: seed.provider?.auth.email,
    state,
    active: state !== "disabled" && seedInUse(seed),
    message: seed.provider?.message,
    syncExcluded: seed.instance?.syncToLinkedMachines === false,
    sharing: sharing.state,
    sharingReason: sharing.reason,
    syncedFrom: sharing.syncedFrom,
    syncedAt: sharing.syncedAt,
    provider: seed.provider,
  };
}

function problemKind(state: ProviderAccountState): ProviderProblemKind | null {
  switch (state) {
    case "error":
    case "signedOut":
    case "notInstalled":
    case "warning":
      return state;
    default:
      return null;
  }
}

export function buildProviderOverview(input: {
  readonly machines: readonly ProviderOverviewMachineInput[];
  readonly usage?: ReadonlyMap<ProviderDriverKind, readonly ProviderUsageWindow[]>;
  /** The main home, which own-here actions target. Defaults to the first machine in display order. */
  readonly homeEnvironmentId?: EnvironmentId;
}): {
  readonly groups: readonly ProviderOverviewGroup[];
  readonly unused: readonly UnusedProvider[];
} {
  interface Draft {
    readonly key: string;
    readonly driver: ProviderDriverKind;
    label: string | null;
    inUse: boolean;
    readonly accounts: Map<EnvironmentId, ProviderOverviewAccount[]>;
  }
  const drafts = new Map<string, Draft>();
  for (const machine of input.machines) {
    for (const seed of machineSeeds(machine)) {
      const key = groupKey(seed.driver, seed.instanceId, seed.instance?.config);
      let draft = drafts.get(key);
      if (draft === undefined) {
        draft = { key, driver: seed.driver, label: null, inUse: false, accounts: new Map() };
        drafts.set(key, draft);
      }
      const account = toAccount(machine.environmentId, seed);
      draft.inUse ||= seedInUse(seed);
      if (seed.driver === "acpRegistry") draft.label ??= account.label;
      const list = draft.accounts.get(machine.environmentId) ?? [];
      list.push(account);
      draft.accounts.set(machine.environmentId, list);
    }
  }

  const definitionOrder = new Map(
    providerClients.definitions.map((definition, index) => [definition.driverKind, index]),
  );
  const groups: ProviderOverviewGroup[] = [];
  for (const draft of drafts.values()) {
    if (!draft.inUse) continue;
    const machines: ProviderOverviewMachine[] = input.machines.map((machine) => {
      const accounts = draft.accounts.get(machine.environmentId) ?? [];
      return {
        environmentId: machine.environmentId,
        label: machine.label,
        state: !machine.connected ? "offline" : accounts.length === 0 ? "notPresent" : "connected",
        accounts,
      };
    });
    // The home is where "Add here" acts. Until it has the provider, name the
    // machines that do, so the row can offer to add it here or remove it there.
    const homeEnvironmentId = input.homeEnvironmentId ?? machines[0]?.environmentId;
    const home = machines.find((machine) => machine.environmentId === homeEnvironmentId);
    const onlyOn =
      home === undefined || home.accounts.length > 0
        ? []
        : machines.filter((machine) => machine !== home && machine.accounts.length > 0);
    const problems: ProviderOverviewProblem[] = [];
    const sharing: {
      sources: string[];
      signInNeeded: string[];
      installNeeded: string[];
      localOnly: string[];
    } = { sources: [], signInNeeded: [], installNeeded: [], localOnly: [] };
    let activeMachines = 0;
    let readyMachines = 0;
    for (const machine of machines) {
      const active = machine.accounts.filter((account) => account.active);
      if (active.length === 0) continue;
      activeMachines += 1;
      if (machine.state === "offline") {
        problems.push({
          kind: "offline",
          environmentId: machine.environmentId,
          environmentLabel: machine.label,
          instanceId: null,
          driver: draft.driver,
          message: undefined,
        });
        continue;
      }
      if (active.some((account) => account.state === "ready")) readyMachines += 1;
      const addMachine = (list: string[]) => {
        if (!list.includes(machine.label)) list.push(machine.label);
      };
      if (active.some((account) => account.sharing === "readyToShare")) {
        addMachine(sharing.sources);
      }
      if (active.some((account) => account.sharing === "needsSignIn")) {
        addMachine(sharing.signInNeeded);
      }
      if (active.some((account) => account.sharing === "missingCli")) {
        addMachine(sharing.installNeeded);
      }
      if (active.some((account) => account.sharing === "localOnly")) {
        addMachine(sharing.localOnly);
      }
      for (const account of active) {
        const kind = problemKind(account.state);
        if (kind === null) continue;
        problems.push({
          kind,
          environmentId: machine.environmentId,
          environmentLabel: machine.label,
          instanceId: account.instanceId,
          driver: account.driver,
          message: account.message,
        });
      }
    }
    problems.sort(
      (left, right) => PROBLEM_ORDER.indexOf(left.kind) - PROBLEM_ORDER.indexOf(right.kind),
    );
    const windows = draft.driver === "acpRegistry" ? [] : (input.usage?.get(draft.driver) ?? []);
    const usage = windows.reduce<ProviderUsageWindow | null>(
      (lowest, window) =>
        lowest === null || window.remainingPercent < lowest.remainingPercent ? window : lowest,
      null,
    );
    groups.push({
      key: draft.key,
      driver: draft.driver,
      label: draft.label ?? driverLabel(draft.driver),
      machines,
      onlyOn,
      activeMachines,
      readyMachines,
      problem: problems[0] ?? null,
      otherProblems: Math.max(0, problems.length - 1),
      usage,
      sharing,
    });
  }
  groups.sort(
    (left, right) =>
      (definitionOrder.get(left.driver) ?? Number.MAX_SAFE_INTEGER) -
        (definitionOrder.get(right.driver) ?? Number.MAX_SAFE_INTEGER) ||
      left.label.localeCompare(right.label),
  );

  const usedDrivers = new Set(groups.map((group) => group.driver));
  const removedDefaults = new Set(
    input.machines.flatMap((machine) => (machine.removedInstanceIds ?? []).map(String)),
  );
  const unused = providerClients.definitions
    .filter(
      (definition) =>
        definition.driverKind !== "acpRegistry" && !usedDrivers.has(definition.driverKind),
    )
    .map((definition) => ({
      driver: definition.driverKind,
      label: definition.label,
      hasDefaultInstance:
        definition.hasDefaultInstance !== false &&
        !removedDefaults.has(String(defaultInstanceIdForDriver(definition.driverKind))),
    }));
  return { groups, unused };
}
