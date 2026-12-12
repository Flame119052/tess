import type { EnvironmentId } from "@t3tools/contracts";

/** What placement knows about one linked machine at decision time. */
export interface ComputeCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reachable: boolean;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number;
  readonly memoryTotalGb: number;
  readonly diskFreeGb: number | null;
  readonly severePressure: boolean;
  readonly openTasks: number;
  readonly weight?: number;
  /** A provider there can run this task's driver/model. */
  readonly hasProvider: boolean;
  /** The protected host machine, which gets the least work. */
  readonly protectedHost: boolean;
  /** Load-guard state there; absent on older peers (treated as unknown). */
  readonly loadGuardState?: "calm" | "busy" | "queueing" | undefined;
  /** A read-only link can never take delegated work. */
  readonly readOnly?: boolean | undefined;
  readonly queuedCount?: number | undefined;
}

const score = (candidate: ComputeCandidate): number => {
  const cpu = (candidate.cpuUsedPercent ?? 50) / 100;
  const memoryRatio =
    candidate.memoryTotalGb > 0
      ? Math.max(0, Math.min(1, candidate.memoryAvailableGb / candidate.memoryTotalGb))
      : 0.5;
  const diskPressure = candidate.diskFreeGb === null ? 0 : candidate.diskFreeGb < 10 ? 0.5 : 0;
  return (
    (1 +
      cpu +
      (1 - memoryRatio) +
      diskPressure +
      candidate.openTasks * 0.75 +
      (candidate.queuedCount ?? 0) * 2 +
      (candidate.protectedHost ? 5 : 0)) /
    (candidate.weight ?? 50)
  );
};

/**
 * The least-loaded eligible machine, or null when none can take the work:
 * unreachable, stalling, out of disk, or without a usable provider there
 * are all disqualifying, and open tasks spread work across the rest.
 */
export const pickComputeEnvironment = (
  candidates: ReadonlyArray<ComputeCandidate>,
): ComputeCandidate | null => {
  const eligible = candidates.filter(
    (candidate) =>
      candidate.reachable &&
      (candidate.weight ?? 50) > 0 &&
      candidate.readOnly !== true &&
      candidate.hasProvider &&
      !candidate.severePressure &&
      !(candidate.diskFreeGb !== null && candidate.diskFreeGb < 2) &&
      candidate.memoryAvailableGb >= 0.5,
  );
  if (eligible.length === 0) return null;
  // Rank by guard knowledge: a reporting calm machine beats an unknown
  // one, which beats a busy/queueing one. Only the best tier present wins.
  const calm = eligible.filter((candidate) => candidate.loadGuardState === "calm");
  const unknown = eligible.filter((candidate) => candidate.loadGuardState === undefined);
  const pool = calm.length > 0 ? calm : unknown.length > 0 ? unknown : eligible;
  return pool.toSorted((a, b) => score(a) - score(b))[0] ?? null;
};
