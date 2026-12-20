import type { EnvironmentId, JobClass, MachineReserve } from "@t3tools/contracts";

import { decideFleetPlacement, type FleetMachineSnapshot } from "../placement/fleetPlacement.ts";

/** What placement knows about one linked machine at decision time. */
export interface ComputeCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reachable: boolean;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number | null;
  readonly memoryTotalGb: number | null;
  readonly diskFreeGb: number | null;
  readonly severePressure: boolean;
  readonly openTasks: number;
  readonly weight?: number;
  /** A provider there can run this task's driver/model. */
  readonly hasProvider: boolean;
  /** Load-guard state there; absent on older peers (treated as unknown). */
  readonly loadGuardState?: "calm" | "busy" | "queueing" | undefined;
  /** A read-only link can never take delegated work. */
  readonly readOnly?: boolean | undefined;
  readonly queuedCount?: number | undefined;
  /** Reading age on the sampling machine's clock; absent on legacy peers. */
  readonly sampleAgeMs?: number | null | undefined;
  /** Coordinator time (epoch ms) when the reading was received. */
  readonly receivedAtMs?: number | null | undefined;
  readonly cpuCount?: number | null | undefined;
  /** The machine's own reported reserve; absent keeps the coordinator default. */
  readonly reserve?: MachineReserve | null | undefined;
  /** The coordinator host itself; excluded unless explicitly allowed. */
  readonly isCoordinatorHost?: boolean | undefined;
  /** True when its build holds each job's declared class against its own reserve at admission. */
  readonly enforcesJobClass?: boolean | undefined;
}

export interface ComputePlacementOptions {
  readonly jobClass?: JobClass;
  /** Coordinator time (epoch ms) at the decision; ages each reading from receipt. */
  readonly nowMs?: number | null;
  readonly staleMs?: number;
  /** True only when the caller explicitly targeted the coordinator host. */
  readonly allowCoordinatorHost?: boolean;
  /** True when the calling thread explicitly bypassed the resource queue. */
  readonly bypassResourceQueue?: boolean;
}

export type ComputeDecision =
  | { readonly type: "place"; readonly candidate: ComputeCandidate }
  | { readonly type: "wait"; readonly reason: string };

const toSnapshot = (candidate: ComputeCandidate): FleetMachineSnapshot => ({
  environmentId: candidate.environmentId,
  label: candidate.label,
  reachable: candidate.reachable,
  sampleAgeMs: candidate.sampleAgeMs ?? null,
  receivedAtMs: candidate.receivedAtMs ?? null,
  cpuUsedPercent: candidate.cpuUsedPercent,
  cpuCount: candidate.cpuCount ?? null,
  memoryAvailableGb: candidate.memoryAvailableGb,
  memoryTotalGb: candidate.memoryTotalGb,
  diskFreeGb: candidate.diskFreeGb,
  loadLevel: null,
  loadGuardState: candidate.loadGuardState,
  severePressure: candidate.severePressure,
  runningHelpers: 0,
  maxHelpers: null,
  openTasks: candidate.openTasks,
  queuedCount: candidate.queuedCount ?? 0,
  weight: candidate.weight ?? 50,
  reportedReserve: candidate.reserve ?? null,
  enforcesJobClass: candidate.enforcesJobClass === true,
  isCoordinatorHost: candidate.isCoordinatorHost === true,
});

/**
 * The shared fleet decision for compute placement, or a plain wait reason.
 * Diskless, providerless and read-only machines never reach it.
 */
export const decideComputeEnvironment = (
  candidates: ReadonlyArray<ComputeCandidate>,
  options: ComputePlacementOptions = {},
): ComputeDecision => {
  const bypass = options.bypassResourceQueue === true;
  const eligible = candidates.filter(
    (candidate) =>
      (candidate.weight ?? 50) > 0 &&
      candidate.readOnly !== true &&
      candidate.hasProvider &&
      !(candidate.diskFreeGb !== null && candidate.diskFreeGb < 2) &&
      (bypass ||
        !(
          candidate.memoryAvailableGb !== null &&
          candidate.memoryTotalGb !== null &&
          candidate.memoryTotalGb > 0 &&
          candidate.memoryAvailableGb < 0.5
        )),
  );
  const snapshots = eligible.map(toSnapshot);
  const candidateBySnapshot = new Map(
    snapshots.map((snapshot, index) => [snapshot, eligible[index]!]),
  );
  const decision = decideFleetPlacement({
    machines: snapshots,
    jobClass: options.jobClass ?? "light",
    nowMs: options.nowMs ?? null,
    ...(options.staleMs === undefined ? {} : { staleMs: options.staleMs }),
    allowCoordinatorHost: options.allowCoordinatorHost === true,
    bypassResourceQueue: bypass,
  });
  if (decision.type === "wait") return decision;
  const candidate = candidateBySnapshot.get(decision.machine);
  return candidate === undefined
    ? { type: "wait", reason: "waiting: no machine can take this job now" }
    : { type: "place", candidate };
};

/**
 * The least-loaded eligible machine, or null when none can take the work.
 */
export const pickComputeEnvironment = (
  candidates: ReadonlyArray<ComputeCandidate>,
  options: ComputePlacementOptions = {},
): ComputeCandidate | null => {
  const decision = decideComputeEnvironment(candidates, options);
  return decision.type === "place" ? decision.candidate : null;
};
