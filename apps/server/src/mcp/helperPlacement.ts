import type {
  EnvironmentId,
  JobClass,
  LoadGuardLevel,
  LoadGuardSettings,
  MachineReserve,
  OrchestratorMcpCapabilitiesResult,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@t3tools/contracts";

import {
  assessFleetMachine,
  compareFleetAssessments,
  type FleetAssessment,
  type FleetMachineSnapshot,
} from "../placement/fleetPlacement.ts";

/** Free resources a machine sampled for itself; absent from older machines. */
export interface PlacementMachineResources {
  /** Milliseconds between sampling and the reply, on that machine's own clock. */
  readonly sampleAgeMs: number;
  readonly cpuCount: number;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number;
  readonly memoryTotalGb: number;
  readonly diskFreeGb: number | null;
  /** The machine's own reserve from its settings; absent keeps the coordinator default. */
  readonly reserve?: MachineReserve;
}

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
  readonly resources?: PlacementMachineResources;
  /** True when its build holds each job's declared class against its own reserve at admission. */
  readonly enforcesJobClass?: boolean;
  /** Coordinator time (epoch ms) when its reading was received. */
  readonly receivedAtMs?: number;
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
      /** True when the calling thread bypassed the resource queue for this placement. */
      readonly bypassed?: boolean;
      /** Why it waits, when the reserve or another placement call kept it back. */
      readonly waitReason?: string;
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
  receivedAtMs?: number,
): PlacementMachine => ({
  environmentId,
  label,
  helpersHere: capabilities.machine?.helpersHere ?? "whenAsked",
  runningHelpers: capabilities.machine?.runningHelpers ?? 0,
  maxHelpers: capabilities.machine?.maxHelpers ?? null,
  load: capabilities.machine?.load ?? "calm",
  providers: capabilities.providers,
  ...(capabilities.machine?.resources === undefined
    ? {}
    : { resources: capabilities.machine.resources }),
  enforcesJobClass: capabilities.machine?.enforcesJobClass === true,
  ...(receivedAtMs === undefined ? {} : { receivedAtMs }),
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

const hasSlotRoom = (machine: PlacementMachine) =>
  (machine.maxHelpers === null || machine.runningHelpers < machine.maxHelpers) &&
  machine.load !== "severe";

const fleetSnapshot = (machine: PlacementMachine, weight: number): FleetMachineSnapshot => ({
  environmentId: machine.environmentId,
  label: machine.label,
  reachable: machine.unreachable === undefined,
  sampleAgeMs: machine.resources?.sampleAgeMs ?? null,
  receivedAtMs: machine.receivedAtMs ?? null,
  cpuUsedPercent: machine.resources?.cpuUsedPercent ?? null,
  cpuCount: machine.resources?.cpuCount ?? null,
  memoryAvailableGb: machine.resources?.memoryAvailableGb ?? null,
  memoryTotalGb: machine.resources?.memoryTotalGb ?? null,
  diskFreeGb: machine.resources?.diskFreeGb ?? null,
  loadLevel: machine.load,
  loadGuardState: undefined,
  severePressure: false,
  runningHelpers: machine.runningHelpers,
  maxHelpers: machine.maxHelpers,
  openTasks: 0,
  queuedCount: 0,
  reportedReserve: machine.resources?.reserve ?? null,
  enforcesJobClass: machine.enforcesJobClass === true,
  isCoordinatorHost: machine.environmentId === null,
  weight,
});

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
 * with a free slot and lower load, breaking ties locally. Ranking and reserve fit come
 * from the shared fleet decision; a heavy job is never placed on a stale reading.
 */
export function placeHelper(input: {
  readonly preferences?: PlacementPreferences;
  readonly named: EnvironmentId | null | undefined;
  readonly choices: ReadonlyArray<PlacementChoice | RequestedProvider>;
  readonly machines: ReadonlyArray<PlacementMachine>;
  readonly jobClass?: JobClass;
  readonly nowMs?: number;
  readonly bypassResourceQueue?: boolean;
}): Placement {
  const bypass = input.bypassResourceQueue === true;
  const jobClass = input.jobClass ?? "light";
  const nowMs = input.nowMs ?? null;
  // An explicit naming is the only way onto the coordinator host itself.
  const allowCoordinatorHost = input.named !== undefined;
  const isNamed = (machine: PlacementMachine) =>
    input.named !== undefined && machine.environmentId === input.named;
  const weight = (machine: PlacementMachine) =>
    machineWeight(input.preferences, machine.environmentId);
  const assessments = new Map<PlacementMachine, FleetAssessment>();
  const assess = (machine: PlacementMachine): FleetAssessment => {
    const existing = assessments.get(machine);
    if (existing !== undefined) return existing;
    const assessed = assessFleetMachine(fleetSnapshot(machine, weight(machine)), {
      jobClass,
      nowMs,
      allowCoordinatorHost,
    });
    assessments.set(machine, assessed);
    return assessed;
  };
  // A stale reading never takes a heavy job; a legacy peer (no reading) still may,
  // and its own admission is the backstop.
  const staleForHeavy = (machine: PlacementMachine) =>
    jobClass === "heavy" && assess(machine).freshnessTier === 2;
  // An older build admits every job as light, so a non-light job never goes to one,
  // named or not: its reserve check would not see the class this decision sized it by.
  const cannotSize = (machine: PlacementMachine) =>
    jobClass !== "light" && machine.enforcesJobClass !== true;
  const hasRoom = (machine: PlacementMachine) =>
    hasSlotRoom(machine) && !staleForHeavy(machine) && assess(machine).fits;
  const eligible = input.machines.filter(
    (machine) =>
      machine.unreachable === undefined &&
      (input.named === undefined
        ? // The coordinator host takes no placed helpers unless a task names it.
          machine.environmentId !== null && machine.helpersHere === "always" && weight(machine) > 0
        : isNamed(machine)),
  );
  const ordered = eligible.toSorted((left, right) =>
    compareFleetAssessments(assess(left), assess(right)),
  );
  for (const queued of [false, true]) {
    for (const choice of input.choices) {
      for (const machine of ordered) {
        if (cannotSize(machine)) continue;
        if (!queued && !hasRoom(machine)) continue;
        if (!bypass && staleForHeavy(machine) && input.named === undefined) continue;
        // Automatic placement never dispatches a job that eats into a machine's
        // reserve; an explicitly named machine takes it queued instead, and its
        // own admission holds the run there.
        if (!bypass && input.named === undefined && !assess(machine).fits) continue;
        const provider = selectPlacementProvider(machine.providers, choice);
        if ("instanceId" in provider) {
          const assessment = assess(machine);
          const resourceHeld = !hasRoom(machine) || !assessment.fits || staleForHeavy(machine);
          const bypassing = bypass && resourceHeld;
          return {
            type: "start",
            machine,
            providerInstanceId: provider.instanceId,
            choice: provider.choice,
            queued: !hasRoom(machine) && !bypassing,
            ...(bypassing ? { bypassed: true } : {}),
            ...(!bypassing && !assessment.fits
              ? { waitReason: "it is keeping room for its other work" }
              : !bypassing && staleForHeavy(machine)
                ? {
                    waitReason:
                      "its load reading is too old to trust with a heavy job; its own guard decides",
                  }
                : {}),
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
      if (machine.environmentId === null && input.named === undefined) {
        return `${machine.label}: coordinator host takes no placed helpers; name it to run work there`;
      }
      if (cannotSize(machine)) {
        return `${machine.label}: runs a build that cannot hold reserves for ${jobClass} jobs`;
      }
      if (staleForHeavy(machine) && input.named === undefined) {
        return `${machine.label}: load reading too old to trust with a heavy job`;
      }
      if (input.named === undefined && !assess(machine).fits) {
        return `${machine.label}: keeping room for its other work`;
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
  if (placement.bypassed) return `Runs on ${where} (bypassing resource queue).`;
  if (!placement.queued) return `Runs on ${where}.`;
  const why =
    placement.waitReason ??
    (machine.load === "severe"
      ? "it is busy"
      : `it already runs ${machine.runningHelpers} of ${machine.maxHelpers} helpers`);
  return `Queued on ${where} because ${why}; it starts by itself when there is room.`;
}
