import type {
  EnvironmentId,
  LoadGuardLevel,
  OrchestratorMcpCapabilitiesResult,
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

/** A machine on an older version reports no `machine`: it takes helpers with no limit. */
export const placementMachine = (
  environmentId: EnvironmentId | null,
  label: string,
  capabilities: OrchestratorMcpCapabilitiesResult,
): PlacementMachine => ({
  environmentId,
  label,
  helpersHere: capabilities.machine?.helpersHere ?? "always",
  runningHelpers: capabilities.machine?.runningHelpers ?? 0,
  maxHelpers: capabilities.machine?.maxHelpers ?? null,
  load: capabilities.machine?.load ?? "calm",
  providers: capabilities.providers,
});

const LOAD_RANK: Record<LoadGuardLevel, number> = { calm: 0, elevated: 1, severe: 2 };

const hasRoom = (machine: PlacementMachine) =>
  (machine.maxHelpers === null || machine.runningHelpers < machine.maxHelpers) &&
  machine.load !== "severe";

/** Why this machine cannot run the choice at all, or undefined with the instance that can. */
function providerFor(
  machine: PlacementMachine,
  choice: PlacementChoice,
): { readonly instanceId: string } | { readonly problem: string } {
  const matching = machine.providers.filter(
    (provider) => provider.driverKind === choice.driverKind,
  );
  if (matching.length === 0) return { problem: `no ${choice.driverKind} provider` };
  const problems: Array<string> = [];
  for (const provider of matching) {
    const name = provider.displayName ?? provider.providerInstanceId;
    if (!provider.canRunChildTask) {
      problems.push(provider.constraints.join(" ") || `${name} cannot run helpers`);
      continue;
    }
    const model = provider.models.find((candidate) => candidate.id === choice.model);
    if (model === undefined && (provider.omittedModels ?? 0) === 0) {
      problems.push(`${name} has no model ${choice.model}`);
      continue;
    }
    if (model?.outOfQuotaUntil !== undefined) {
      problems.push(
        model.outOfQuotaUntil === null
          ? `${name} is out of quota for ${choice.model}`
          : `${name} is out of quota for ${choice.model} until ${model.outOfQuotaUntil}`,
      );
      continue;
    }
    return { instanceId: provider.providerInstanceId };
  }
  return { problem: problems.join("; ") };
}

/**
 * Where a helper starts. A machine named by the task comes first; otherwise this machine, when it
 * takes helpers, then the least loaded linked machine. A machine that only takes helpers when
 * asked is never picked unasked. With no room anywhere it queues where a slot frees first.
 */
export function placeHelper(input: {
  readonly named: EnvironmentId | null | undefined;
  readonly choices: ReadonlyArray<PlacementChoice>;
  readonly machines: ReadonlyArray<PlacementMachine>;
}): Placement {
  const isNamed = (machine: PlacementMachine) =>
    input.named !== undefined && machine.environmentId === input.named;
  const eligible = input.machines.filter(
    (machine) =>
      machine.unreachable === undefined && (isNamed(machine) || machine.helpersHere === "always"),
  );
  const rank = (machine: PlacementMachine) => [
    isNamed(machine) ? 0 : 1,
    machine.environmentId === null ? 0 : 1,
    LOAD_RANK[machine.load],
    machine.maxHelpers === null ? 0 : machine.runningHelpers / machine.maxHelpers,
    machine.runningHelpers,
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
        const provider = providerFor(machine, choice);
        if ("instanceId" in provider) {
          return {
            type: "start",
            machine,
            providerInstanceId: provider.instanceId,
            choice,
            queued: !hasRoom(machine),
          };
        }
      }
    }
  }
  const reasons = input.machines.map((machine) => {
    if (machine.unreachable !== undefined) return `${machine.label}: ${machine.unreachable}`;
    if (!isNamed(machine) && machine.helpersHere === "whenAsked") {
      return `${machine.label}: takes helpers only when a task names it`;
    }
    const problems = input.choices.map((choice) => {
      const provider = providerFor(machine, choice);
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
