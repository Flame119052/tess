import {
  JOB_CLASS_COSTS,
  defaultMachineReserve,
  type EnvironmentId,
  type JobClass,
  type LoadGuardLevel,
  type MachineReserve,
} from "@t3tools/contracts";

/** A reading older than this counts as stale, however good it looks. */
const STALE_SNAPSHOT_MS = 2 * 60_000;

/** What every placement caller knows about one machine at decision time. */
export interface FleetMachineSnapshot {
  /** Null for this machine. */
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly reachable: boolean;
  /**
   * Milliseconds between sampling and the reply, on the sampling machine's own
   * clock; null on legacy peers that report no reading at all.
   */
  readonly sampleAgeMs: number | null;
  /** Coordinator time (epoch ms) when the reading was received; null when unknown. */
  readonly receivedAtMs: number | null;
  readonly cpuUsedPercent: number | null;
  readonly cpuCount: number | null;
  readonly memoryAvailableGb: number | null;
  readonly memoryTotalGb: number | null;
  readonly diskFreeGb: number | null;
  /** Load-guard level there; null where unknown. */
  readonly loadLevel: LoadGuardLevel | null;
  /** Load-guard state there; absent on older peers (treated as unknown). */
  readonly loadGuardState: "calm" | "busy" | "queueing" | undefined;
  /** Work there is stalling (compute placement's hard exclusion). */
  readonly severePressure: boolean;
  readonly runningHelpers: number;
  readonly maxHelpers: number | null;
  readonly openTasks: number;
  readonly queuedCount: number;
  readonly weight: number;
  /** The reserve the machine itself holds and reported; null when it reported none. */
  readonly reportedReserve: MachineReserve | null;
  /**
   * True when the machine's build holds each job's declared class against its own
   * reserve at admission; false on older builds that would run it as light.
   */
  readonly enforcesJobClass: boolean;
  /** The machine running this coordinator; it takes no placed helpers unless named. */
  readonly isCoordinatorHost: boolean;
}

/**
 * The reserve no placed job may eat into: the machine's own reported value,
 * or the shared default (15% of RAM, at least 1 GB) when it reported none.
 */
function machineReserve(machine: FleetMachineSnapshot): MachineReserve {
  return machine.reportedReserve ?? defaultMachineReserve(machine.memoryTotalGb);
}

export interface FleetAssessment {
  readonly machine: FleetMachineSnapshot;
  /** 0 fresh, 1 legacy (no reading reported), 2 stale (reading too old). */
  readonly freshnessTier: number;
  /** True when the reading is fresh enough to trust for any job class. */
  readonly fresh: boolean;
  /** True when no reading was reported at all (a legacy peer). */
  readonly legacy: boolean;
  /** True when free RAM and CPU are both known well enough to judge the fit. */
  readonly fitKnown: boolean;
  /** False only when the job provably does not fit above the reserve. */
  readonly fits: boolean;
  readonly reserve: MachineReserve;
  readonly usableMemoryGb: number | null;
  readonly usableCpu: number | null;
  /** 0 calm, 1 unknown, 2 busy/elevated, 3 queueing/severe. */
  readonly loadTier: number;
  readonly score: number;
  /** Why placement must skip this machine, when it must; always starts with its label. */
  readonly skipReason: string | null;
}

const loadTierOf = (machine: FleetMachineSnapshot): number => {
  if (machine.loadGuardState !== undefined) {
    return machine.loadGuardState === "calm" ? 0 : machine.loadGuardState === "busy" ? 2 : 3;
  }
  if (machine.loadLevel !== null) {
    return machine.loadLevel === "calm" ? 0 : machine.loadLevel === "elevated" ? 2 : 3;
  }
  return 1;
};

const scoreOf = (machine: FleetMachineSnapshot): number => {
  const cpu = (machine.cpuUsedPercent ?? 50) / 100;
  const memoryRatio =
    machine.memoryAvailableGb !== null &&
    machine.memoryTotalGb !== null &&
    machine.memoryTotalGb > 0
      ? Math.max(0, Math.min(1, machine.memoryAvailableGb / machine.memoryTotalGb))
      : 0.5;
  const diskPressure = machine.diskFreeGb === null ? 0 : machine.diskFreeGb < 10 ? 0.5 : 0;
  const helperPressure =
    machine.maxHelpers === null || machine.maxHelpers === 0
      ? 0
      : Math.min(1, machine.runningHelpers / machine.maxHelpers);
  return (
    (1 +
      cpu +
      (1 - memoryRatio) +
      diskPressure +
      helperPressure +
      machine.runningHelpers +
      machine.openTasks * 0.75 +
      machine.queuedCount * 2) /
    (machine.weight > 0 ? machine.weight : 1)
  );
};

export interface FleetAssessInput {
  readonly jobClass: JobClass;
  /** Coordinator time (epoch ms) at the decision; with receipt time it ages the reading. */
  readonly nowMs?: number | null;
  readonly staleMs?: number;
  /** True only when the caller explicitly targeted the coordinator host. */
  readonly allowCoordinatorHost?: boolean;
  /** True when the calling thread explicitly bypassed the resource queue. */
  readonly bypassResourceQueue?: boolean;
}

export function assessFleetMachine(
  machine: FleetMachineSnapshot,
  input: FleetAssessInput,
): FleetAssessment {
  const cost = JOB_CLASS_COSTS[input.jobClass];
  const reserve = machineReserve(machine);
  const staleMs = input.staleMs ?? STALE_SNAPSHOT_MS;

  // Freshness is the reading's age on the coordinator's clock: what the sampling
  // machine reported, plus whatever time passed between receipt and decision.
  // Legacy peers report no age at all and sit in their own tier between the two.
  const ageAtDecision =
    machine.sampleAgeMs === null
      ? null
      : machine.sampleAgeMs +
        (machine.receivedAtMs !== null && input.nowMs != null
          ? Math.max(0, input.nowMs - machine.receivedAtMs)
          : 0);
  const freshnessTier = ageAtDecision === null ? 1 : ageAtDecision <= staleMs ? 0 : 2;

  const usableMemoryGb =
    machine.memoryAvailableGb === null
      ? null
      : Math.max(0, machine.memoryAvailableGb - reserve.memoryGb);
  const freeCpu =
    machine.cpuCount === null || machine.cpuUsedPercent === null
      ? null
      : Math.max(
          0,
          machine.cpuCount * (1 - Math.min(100, Math.max(0, machine.cpuUsedPercent)) / 100),
        );
  const usableCpu = freeCpu === null ? null : Math.max(0, freeCpu - reserve.cpu);

  const memoryFits = usableMemoryGb === null ? null : usableMemoryGb >= cost.memoryGb;
  const cpuFits = usableCpu === null ? null : usableCpu >= cost.cpu;
  const fits = memoryFits !== false && cpuFits !== false;
  const fitKnown = memoryFits !== null && cpuFits !== null;

  const { label } = machine;
  const bypass = input.bypassResourceQueue === true;
  let skipReason: string | null = null;
  if (!machine.reachable) {
    skipReason = `${label}: did not answer`;
  } else if (machine.isCoordinatorHost && input.allowCoordinatorHost !== true) {
    skipReason = `${label}: coordinator host takes no placed helpers; name it to run work there`;
  } else if (!bypass && machine.severePressure) {
    skipReason = `${label}: under resource pressure`;
  } else if (!bypass && input.jobClass !== "light" && machine.enforcesJobClass !== true) {
    // An older build admits every job as light, so its reserve check would not
    // see the class this decision sized the job by.
    skipReason = `${label}: runs a build that cannot hold reserves for ${input.jobClass} jobs`;
  } else if (!bypass && !fits) {
    skipReason = `${label}: keeping room for its other work`;
  } else if (!bypass && input.jobClass === "heavy" && freshnessTier === 2) {
    skipReason = `${label}: load reading too old to trust with a heavy job`;
  }

  return {
    machine,
    freshnessTier,
    fresh: freshnessTier === 0,
    legacy: freshnessTier === 1,
    fitKnown,
    fits,
    reserve,
    usableMemoryGb,
    usableCpu,
    loadTier: loadTierOf(machine),
    score: scoreOf(machine),
    skipReason,
  };
}

/**
 * Best first: a fresh reading before a legacy peer before a stale one, calm
 * before busy, a job that provably fits above the reserve before one whose
 * fit is unknown (or that eats into the reserve), then the merged load score.
 */
export function compareFleetAssessments(left: FleetAssessment, right: FleetAssessment): number {
  const key = (assessment: FleetAssessment): ReadonlyArray<number> => [
    assessment.freshnessTier,
    assessment.loadTier,
    !assessment.fits ? 2 : assessment.fitKnown ? 0 : 1,
    assessment.score,
    assessment.machine.environmentId === null ? 0 : 1,
  ];
  const a = key(left);
  const b = key(right);
  const index = a.findIndex((value, position) => value !== b[position]);
  return index === -1 ? 0 : a[index]! - b[index]!;
}

function rankFleetMachines(
  machines: ReadonlyArray<FleetMachineSnapshot>,
  input: FleetAssessInput,
): ReadonlyArray<FleetAssessment> {
  return machines
    .map((machine) => assessFleetMachine(machine, input))
    .toSorted(compareFleetAssessments);
}

export type FleetDecision =
  | {
      readonly type: "place";
      readonly machine: FleetMachineSnapshot;
      readonly assessment: FleetAssessment;
      readonly ranked: ReadonlyArray<FleetAssessment>;
    }
  | {
      readonly type: "wait";
      readonly reason: string;
      readonly ranked: ReadonlyArray<FleetAssessment>;
    };

/**
 * The one placement decision every caller shares, or a plain wait reason
 * such as "waiting: Oracle: keeping room for its other work".
 */
export function decideFleetPlacement(input: {
  readonly machines: ReadonlyArray<FleetMachineSnapshot>;
  readonly jobClass: JobClass;
  readonly nowMs?: number | null;
  readonly staleMs?: number;
  readonly allowCoordinatorHost?: boolean;
  readonly bypassResourceQueue?: boolean;
}): FleetDecision {
  const ranked = rankFleetMachines(input.machines, input);
  const winner = ranked.find((assessment) => assessment.skipReason === null);
  if (winner !== undefined) {
    return { type: "place", machine: winner.machine, assessment: winner, ranked };
  }
  const reasons = [...new Set(ranked.map((assessment) => assessment.skipReason))].filter(
    (reason): reason is string => reason !== null,
  );
  return {
    type: "wait",
    reason: `waiting: ${reasons.length > 0 ? reasons.join("; ") : "no machine can take this job now"}`,
    ranked,
  };
}
