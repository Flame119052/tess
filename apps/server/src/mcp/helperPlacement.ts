import type {
  EnvironmentId,
  LoadGuardLevel,
  LoadGuardSettings,
  OrchestratorMcpCapabilitiesResult,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@t3tools/contracts";

/** A machine that could run a helper, as its own `orchestrator_capabilities` describes it. */
export interface PlacementMachine {
  /** Null for this machine. */
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  /** Why it could not be asked; absent when it answered. */
  readonly unreachable?: string;
  readonly helpersHere: "always" | "whenAsked";
  readonly runningHelpers: number;
  readonly maxHelpers: number | null;
  readonly load: LoadGuardLevel;
  readonly providers: OrchestratorMcpCapabilitiesResult["providers"];
}

/** One provider and model the helper may run on; a request lists them best first. */
export interface PlacementChoice {
  readonly providerInstanceId?: string;
  readonly driverKind: string;
  readonly model: string;
}

export type Placement =
  | {
      readonly type: "start";
      readonly machine: PlacementMachine;
      readonly providerInstanceId: string;
      readonly choice: PlacementChoice;
      /** True when it will wait in that machine's queue for load or a helper slot. */
      readonly queued: boolean;
    }
  | { readonly type: "refuse"; readonly reason: string };

export const unreachableMachine = (
  environmentId: EnvironmentId | null,
  label: string,
  reason: string,
): PlacementMachine => ({
  environmentId,
  label,
  unreachable: reason,
  helpersHere: "whenAsked",
  runningHelpers: 0,
  maxHelpers: null,
  load: "calm",
  providers: [],
});

/** Older peers report neither consent nor capacity. Only explicit requests may use them. */
export const placementMachine = (
  environmentId: EnvironmentId | null,
  label: string,
  capabilities: Pick<OrchestratorMcpCapabilitiesResult, "machine" | "providers">,
): PlacementMachine => ({
  environmentId,
  label,
  helpersHere: capabilities.machine?.helpersHere ?? "whenAsked",
  runningHelpers: capabilities.machine?.runningHelpers ?? 0,
  maxHelpers: capabilities.machine?.maxHelpers ?? null,
  load: capabilities.machine?.load ?? "calm",
  providers: capabilities.providers,
});

export type PlacementPreferences = LoadGuardSettings["machinePreferences"];

export function machineWeight(
  preferences: PlacementPreferences,
  environmentId: EnvironmentId | null,
) {
  if (!preferences?.enabled) return 50;
  return preferences.weights[environmentId ?? preferences.localEnvironmentId] ?? 50;
}

// The capabilities endpoint limits searches to 200 characters. Longer ids must
// still be confirmed in the advertised list.
export const placementModelQuery = (model?: string) =>
  model?.trim() && model.length <= 200 ? { search: model } : {};

const LOAD_RANK: Record<LoadGuardLevel, number> = { calm: 0, elevated: 1, severe: 2 };

const hasRoom = (machine: PlacementMachine) =>
  (machine.maxHelpers === null || machine.runningHelpers < machine.maxHelpers) &&
  machine.load !== "severe";

export type RequestedProvider = {
  readonly driverKind: ProviderDriverKind | undefined;
  readonly providerInstanceId: ProviderInstanceId | undefined;
  readonly model: string | undefined;
  readonly inheritedInstanceId: ProviderInstanceId;
  readonly inheritedModel: string;
};

const inheritedFirst = <T extends { readonly providerInstanceId: ProviderInstanceId }>(
  providers: ReadonlyArray<T>,
  inheritedInstanceId: ProviderInstanceId,
): ReadonlyArray<T> => {
  const inherited = providers.find(
    (provider) => provider.providerInstanceId === inheritedInstanceId,
  );
  return inherited === undefined
    ? providers
    : [inherited, ...providers.filter((provider) => provider !== inherited)];
};

/** An inherited model must be confirmed on its own account. Other accounts use their own defaults. */
export const placementModelForProvider = (
  provider: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<{
      readonly id: string;
      readonly matchedAlias?: string | undefined;
      readonly outOfQuotaUntil?: string | null | undefined;
      readonly favorite?: boolean | undefined;
    }>;
    readonly omittedModels?: number | undefined;
  },
  wanted: {
    readonly model: string | undefined;
    readonly inheritedInstanceId: ProviderInstanceId;
    readonly inheritedModel: string;
  },
): string | undefined => {
  const usableNamed = (name: string) =>
    provider.models.some(
      (candidate) =>
        (candidate.id === name || candidate.matchedAlias === name) &&
        candidate.outOfQuotaUntil === undefined,
    );
  if (wanted.model !== undefined) return usableNamed(wanted.model) ? wanted.model : undefined;
  if (provider.providerInstanceId === wanted.inheritedInstanceId) {
    return usableNamed(wanted.inheritedModel) ? wanted.inheritedModel : undefined;
  }
  const usable = provider.models.filter((model) => model.outOfQuotaUntil === undefined);
  return usable.find((model) => model.favorite)?.id ?? usable[0]?.id;
};

type ListedProvider = PlacementMachine["providers"][number];

function unavailableReason(provider: ListedProvider): string {
  const conditions = new Set(provider.constraints);
  if (conditions.has("Provider instance is disabled.")) return "is disabled";
  if (conditions.has("Provider executable is not installed.")) return "is not installed";
  if (conditions.has("Provider is not authenticated.")) return "needs sign-in";
  if (
    provider.models.length === 0 &&
    provider.constraints.some((message) => message.startsWith("No available models."))
  )
    return "has no available models";
  return "cannot run helpers";
}

export function selectPlacementProvider(
  providers: PlacementMachine["providers"],
  choice: PlacementChoice | RequestedProvider,
):
  | { readonly instanceId: ProviderInstanceId; readonly choice: PlacementChoice }
  | { readonly problem: string; readonly hasRunnableAccount: boolean } {
  const matching = providers.filter(
    (provider) =>
      (choice.driverKind === undefined || provider.driverKind === choice.driverKind) &&
      (choice.providerInstanceId === undefined ||
        choice.providerInstanceId === provider.providerInstanceId),
  );
  if (matching.length === 0)
    return {
      problem: choice.providerInstanceId
        ? `no account ${choice.providerInstanceId}`
        : `no ${choice.driverKind} provider`,
      hasRunnableAccount: false,
    };
  const problems: Array<string> = [];
  const ordered =
    "inheritedInstanceId" in choice
      ? inheritedFirst(matching, choice.inheritedInstanceId)
      : matching;
  let hasRunnableAccount = false;
  for (const provider of ordered) {
    const name = provider.displayName ?? provider.providerInstanceId;
    if (!provider.canRunChildTask) {
      problems.push(`${name} ${unavailableReason(provider)}`);
      continue;
    }
    hasRunnableAccount = true;
    const model =
      "inheritedInstanceId" in choice
        ? (choice.model ??
          (provider.providerInstanceId === choice.inheritedInstanceId
            ? choice.inheritedModel
            : placementModelForProvider(provider, choice)))
        : choice.model;
    const advertised =
      model === undefined
        ? undefined
        : (provider.models.find((candidate) => candidate.id === model) ??
          provider.models.find((candidate) => candidate.matchedAlias === model));
    if (advertised === undefined || model === undefined) {
      problems.push(
        model !== undefined
          ? `${name} has no model ${model}`
          : provider.models.length === 0
            ? `${name} has no available models`
            : `${name} has no models with quota left`,
      );
      continue;
    }
    if (advertised.outOfQuotaUntil !== undefined) {
      problems.push(
        advertised.outOfQuotaUntil === null
          ? `${name} is out of quota for ${advertised.id}`
          : `${name} is out of quota for ${advertised.id} until ${advertised.outOfQuotaUntil}`,
      );
      continue;
    }
    return {
      instanceId: provider.providerInstanceId,
      choice: { driverKind: provider.driverKind, model },
    };
  }
  return { problem: [...new Set(problems)].join("; "), hasRunnableAccount };
}

/**
 * A named task stays on its machine even when it must queue. Otherwise prefer a machine
 * with a free slot and lower load, breaking ties locally.
 */
export function placeHelper(input: {
  readonly preferences?: PlacementPreferences;
  readonly named: EnvironmentId | null | undefined;
  readonly choices: ReadonlyArray<PlacementChoice | RequestedProvider>;
  readonly machines: ReadonlyArray<PlacementMachine>;
}): Placement {
  const isNamed = (machine: PlacementMachine) =>
    input.named !== undefined && machine.environmentId === input.named;
  const weight = (machine: PlacementMachine) =>
    machineWeight(input.preferences, machine.environmentId);
  const eligible = input.machines.filter(
    (machine) =>
      machine.unreachable === undefined &&
      (input.named === undefined
        ? machine.helpersHere === "always" && weight(machine) > 0
        : isNamed(machine)),
  );
  const rank = (machine: PlacementMachine) => [
    LOAD_RANK[machine.load],
    (1 + machine.runningHelpers) / Math.max(1, weight(machine)),
    machine.maxHelpers === null ? 0 : machine.runningHelpers / machine.maxHelpers,
    machine.runningHelpers,
    machine.environmentId === null ? 0 : 1,
  ];
  const ordered = eligible.toSorted((left, right) => {
    const a = rank(left);
    const b = rank(right);
    const index = a.findIndex((value, position) => value !== b[position]);
    return index === -1 ? 0 : a[index]! - b[index]!;
  });
  for (const queued of [false, true]) {
    for (const choice of input.choices) {
      for (const machine of ordered) {
        if (!queued && !hasRoom(machine)) continue;
        const provider = selectPlacementProvider(machine.providers, choice);
        if ("instanceId" in provider) {
          return {
            type: "start",
            machine,
            providerInstanceId: provider.instanceId,
            choice: provider.choice,
            queued: !hasRoom(machine),
          };
        }
      }
    }
  }
  const reasons = input.machines
    .filter((machine) => input.named === undefined || isNamed(machine))
    .map((machine) => {
      if (machine.unreachable !== undefined) return `${machine.label}: ${machine.unreachable}`;
      if (!isNamed(machine) && (machine.helpersHere === "whenAsked" || weight(machine) === 0)) {
        return `${machine.label}: takes helpers only when a task names it`;
      }
      const problems = input.choices.map((choice) => {
        const provider = selectPlacementProvider(machine.providers, choice);
        return "problem" in provider ? provider.problem : "";
      });
      return `${machine.label}: ${[...new Set(problems)].join("; ")}`;
    });
  return {
    type: "refuse",
    reason: `No machine can start this helper. ${reasons.join(". ")}.`,
  };
}

export function placementNote(placement: Extract<Placement, { type: "start" }>): string {
  const { machine } = placement;
  const where = machine.environmentId === null ? "this machine" : machine.label;
  if (!placement.queued) return `Runs on ${where}.`;
  const why =
    machine.load === "severe"
      ? "it is busy"
      : `it already runs ${machine.runningHelpers} of ${machine.maxHelpers} helpers`;
  return `Queued on ${where} because ${why}; it starts by itself when there is room.`;
}
