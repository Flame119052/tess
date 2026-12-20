import {
  JOB_CLASS_COSTS,
  defaultMachineReserve,
  type HostPressure,
  type HostPressureLevel,
  type JobClass,
  type LoadGuardLevel,
  type LoadGuardMeasure,
  type LoadGuardReason,
  type LoadGuardSettings,
} from "@t3tools/contracts";

import { SATURATED_CPU_IDLE } from "../resourceTelemetry/HostResources.ts";

/*
 * Measured on a 16 GB Mac (Dec 1 to 8): 46 of 261 server stalls lasted over 15 s, always with memory
 * pressure and swap growing. Load average is no guide (400 while an idle timer ran on time).
 */
const GiB = 1024 ** 3;
const SWAP_GROWTH_ELEVATED_BYTES_PER_MINUTE = 1 * GiB;
const SWAP_GROWTH_SEVERE_BYTES_PER_MINUTE = 3 * GiB;
const EVENT_LOOP_STALL_ELEVATED_MS = 5_000;
const EVENT_LOOP_STALL_SEVERE_MS = 15_000;
/** A stall explains the next start only while it is recent. */
export const EVENT_LOOP_STALL_MAX_AGE_MS = 2 * 60_000;

export interface LoadSignals {
  readonly pressure: Pick<HostPressure, "memory" | "cpu" | "io">;
  /** Share of memory still free, 0 to 1; null where it cannot be read. */
  readonly memoryFreeShare: number | null;
  /** Null where swap cannot be read. */
  readonly swapGrowthBytesPerMinute: number | null;
  /** The longest recent stall of the server's own event loop; null when none. */
  readonly eventLoopStallMs: number | null;
  /** Lowest load-average-per-core ratio across the recent sample window; null until sustained. */
  readonly sustainedCpuLoadRatio: number | null;
  /** Free bytes on the data volume; null when unreadable. */
  readonly diskFreeBytes: number | null;
  /** Free memory in GB for the reserve check; absent where unreadable. */
  readonly memoryAvailableGb?: number | null;
  /** Total memory in GB, for the default reserve; absent where unreadable. */
  readonly memoryTotalGb?: number | null;
  /** Idle CPU cores for the reserve check; absent where unreadable. */
  readonly cpuFreeCores?: number | null;
}

/**
 * Free bytes under which even a bypassed run waits: the same floor compute
 * placement keeps, so a full disk holds every start. Unknown space proves
 * nothing and does not hold.
 */
const CRITICAL_DISK_FREE_BYTES = 2 * GiB;

export function criticalDiskHold(signals: LoadSignals): boolean {
  return signals.diskFreeBytes !== null && signals.diskFreeBytes < CRITICAL_DISK_FREE_BYTES;
}

export interface ReserveHold {
  readonly reason: "memory" | "cpu";
  readonly measure?: LoadGuardMeasure;
}

/**
 * Whether starting this job would dip into this machine's own reserve. The
 * reserve is the machine's setting, or the shared default (15% of RAM, at
 * least 1 GB) where unset. Unknown free resources prove nothing.
 */
export function reserveBlocked(
  signals: LoadSignals,
  settings: LoadGuardSettings,
  jobClass: JobClass,
): ReserveHold | null {
  const cost = JOB_CLASS_COSTS[jobClass];
  const reserve = settings.reserve ?? defaultMachineReserve(signals.memoryTotalGb ?? null);
  const availableGb = signals.memoryAvailableGb ?? null;
  if (availableGb !== null && availableGb - reserve.memoryGb < cost.memoryGb) {
    return {
      reason: "memory",
      measure: {
        value: Math.max(0, availableGb - reserve.memoryGb),
        unit: "gibibytesFree",
      },
    };
  }
  const freeCores = signals.cpuFreeCores ?? null;
  if (freeCores !== null && freeCores - reserve.cpu < cost.cpu) {
    return { reason: "cpu" };
  }
  return null;
}

/**
 * Load average counts disk waits and stays high after a spike, so it grades CPU pressure
 * only while the CPUs are nearly all busy — the same rule HostResources grades pressure
 * with. A zero load average (Windows) stays calm whatever the CPUs do.
 */
export function busiedLoadRatio(loadPerCpu: number | null, cpuIdle: number | null): number | null {
  if (loadPerCpu === null) return null;
  if (loadPerCpu === 0) return 0;
  if (cpuIdle === null) return null;
  // An idle sample counts as zero so the window's floor drops at once, not when busy samples age out.
  return cpuIdle < SATURATED_CPU_IDLE ? loadPerCpu : 0;
}

/**
 * The sustained floor of a sample window: the minimum ratio among samples inside it, or null
 * until at least two samples cover the window. A one-off spike never grades CPU pressure.
 */
export function sustainedLoadRatio(
  samples: ReadonlyArray<{ readonly at: number; readonly ratio: number }>,
  now: number,
  windowMs: number,
): number | null {
  const recent = samples.filter((sample) => now - sample.at <= windowMs);
  if (recent.length < 2) return null;
  return Math.min(...recent.map((sample) => sample.ratio));
}

const RANK: Record<LoadGuardLevel, number> = { calm: 0, elevated: 1, severe: 2 };
const FROM_HOST: Record<HostPressureLevel, LoadGuardLevel> = {
  none: "calm",
  elevated: "elevated",
  severe: "severe",
};

const worst = (...levels: ReadonlyArray<LoadGuardLevel>): LoadGuardLevel =>
  levels.reduce((left, right) => (RANK[right] > RANK[left] ? right : left), "calm");

const gradeAbove = (value: number | null, elevated: number, severe: number): LoadGuardLevel =>
  value === null || value < elevated ? "calm" : value < severe ? "elevated" : "severe";

/** A criterion that held, with the reading that crossed its threshold when there is one. */
export interface LoadCause {
  readonly reason: LoadGuardReason;
  readonly level: LoadGuardLevel;
  readonly measure?: LoadGuardMeasure;
}

export interface LoadGrade {
  readonly level: LoadGuardLevel;
  /** Busiest first. */
  readonly causes: ReadonlyArray<LoadCause>;
}

/**
 * Every criterion that is on and over its threshold, plus the signals that always count. A
 * criterion's own measurement is severe, which holds starts; the system's pressure grade only
 * raises the level clients see.
 */
export function gradeLoad(signals: LoadSignals, settings: LoadGuardSettings): LoadGrade {
  const causes: Array<LoadCause> = [];
  const add = (
    reason: LoadGuardReason,
    level: LoadGuardLevel,
    measure?: LoadGuardMeasure,
  ): void => {
    if (level === "calm") return;
    causes.push(measure === undefined ? { reason, level } : { reason, level, measure });
  };

  if (settings.memoryEnabled) {
    const freePercent = signals.memoryFreeShare === null ? null : signals.memoryFreeShare * 100;
    const short = freePercent !== null && freePercent < settings.memoryFreePercent;
    add(
      "memory",
      worst(FROM_HOST[signals.pressure.memory], short ? "severe" : "calm"),
      short && freePercent !== null
        ? { value: Math.round(freePercent), unit: "percentFree" }
        : undefined,
    );
  }
  if (settings.cpuEnabled) {
    const ratio = signals.sustainedCpuLoadRatio;
    const over = ratio !== null && ratio >= settings.cpuLoadPerCore;
    // Raw load average alone is no guide (400 while an idle timer ran on time); only the
    // sustained floor across the sample window counts, against the configured threshold.
    add(
      "cpu",
      worst(FROM_HOST[signals.pressure.cpu], over ? "severe" : "calm"),
      over && ratio !== null ? { value: ratio, unit: "loadPerCore" } : undefined,
    );
  }
  if (settings.diskEnabled) {
    const free = signals.diskFreeBytes;
    const threshold = settings.diskFreeGiB * GiB;
    add(
      "disk",
      free !== null && free < threshold ? "severe" : "calm",
      free !== null && free < threshold ? { value: free / GiB, unit: "gibibytesFree" } : undefined,
    );
  }
  const growth = signals.swapGrowthBytesPerMinute;
  const swapLevel = gradeAbove(
    growth,
    SWAP_GROWTH_ELEVATED_BYTES_PER_MINUTE,
    SWAP_GROWTH_SEVERE_BYTES_PER_MINUTE,
  );
  add(
    "swap",
    swapLevel,
    growth !== null && swapLevel !== "calm"
      ? { value: growth / GiB, unit: "gibibytesPerMinute" }
      : undefined,
  );
  add(
    "eventLoop",
    gradeAbove(signals.eventLoopStallMs, EVENT_LOOP_STALL_ELEVATED_MS, EVENT_LOOP_STALL_SEVERE_MS),
  );
  add("io", FROM_HOST[signals.pressure.io]);

  const busy = causes.toSorted((left, right) => RANK[right.level] - RANK[left.level]);
  return { level: busy[0]?.level ?? "calm", causes: busy };
}

export interface Waiter {
  readonly since: number;
  /** Arrival number: first come, first served even when two arrive in the same millisecond. */
  readonly order: number;
  readonly reason: LoadGuardReason;
  readonly measure?: LoadGuardMeasure;
  readonly lastAskedAt: number;
}

export interface AdmissionContext {
  readonly now: number;
  readonly level: LoadGuardLevel;
  readonly settings: LoadGuardSettings;
  /** When the previous run was let through; null when none was. */
  readonly lastAdmittedAt: number | null;
  /** True when this run is the longest waiting of those asking, or no one else waits. */
  readonly isOldestWaiter: boolean;
  readonly anyoneWaiting: boolean;
  /** When this run first waited; null if it has not yet. */
  readonly waitingSince: number | null;
}

/** Whether a new run starts now. Everything already running is left alone. */
export function admits(context: AdmissionContext): boolean {
  const { settings, level, now } = context;
  if (!settings.enabled) return true;
  if (context.anyoneWaiting && !context.isOldestWaiter) return false;
  const spacingMs = settings.startSpacingSeconds * 1000;
  const spaced = context.lastAdmittedAt === null || now - context.lastAdmittedAt >= spacingMs;
  // Past the longest wait a run starts even under load, but still one at a time:
  // oldest first (above) and respecting the spacing between starts.
  if (
    settings.maxWaitMinutes > 0 &&
    context.waitingSince !== null &&
    now - context.waitingSince >= settings.maxWaitMinutes * 60_000
  ) {
    return spaced;
  }
  if (level === "severe") return false;
  // Only just over the line: starts trickle one at a time, spaced out, unless the setting
  // also holds work while the machine is merely elevated.
  if (level === "elevated") return settings.pauseAt === "severe" && spaced;
  // Calm again: the waiting queue drains one at a time.
  return context.anyoneWaiting ? spaced : true;
}
