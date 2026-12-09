import type {
  HostPressure,
  HostPressureLevel,
  LoadGuardLevel,
  LoadGuardReason,
  LoadGuardSettings,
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
  /** Null where swap cannot be read. */
  readonly swapGrowthBytesPerMinute: number | null;
  /** The longest recent stall of the server's own event loop; null when none. */
  readonly eventLoopStallMs: number | null;
  /** Lowest load-average-per-core ratio across the recent sample window; null until sustained. */
  readonly sustainedCpuLoadRatio?: number | null;
  /** Free bytes on the data volume; null when unreadable. */
  readonly diskFreeBytes?: number | null;
}

export interface LoadThresholds {
  readonly cpuElevatedRatio: number;
  readonly cpuSevereRatio: number;
  readonly diskElevatedBytes: number;
  readonly diskSevereBytes: number;
}

export const DEFAULT_LOAD_THRESHOLDS: LoadThresholds = {
  cpuElevatedRatio: 2,
  cpuSevereRatio: 4,
  diskElevatedBytes: 20 * GiB,
  diskSevereBytes: 8 * GiB,
};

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

const gradeBelow = (
  freeBytes: number | null,
  elevatedBytes: number,
  severeBytes: number,
): LoadGuardLevel => {
  if (freeBytes === null) return "calm";
  if (freeBytes < Math.min(severeBytes, elevatedBytes)) return "severe";
  return freeBytes < elevatedBytes ? "elevated" : "calm";
};

const RANK: Record<LoadGuardLevel, number> = { calm: 0, elevated: 1, severe: 2 };
const FROM_HOST: Record<HostPressureLevel, LoadGuardLevel> = {
  none: "calm",
  elevated: "elevated",
  severe: "severe",
};

const gradeAbove = (value: number | null, elevated: number, severe: number): LoadGuardLevel =>
  value === null || value < elevated ? "calm" : value < severe ? "elevated" : "severe";

export interface LoadGrade {
  readonly level: LoadGuardLevel;
  /** Busiest first. */
  readonly reasons: ReadonlyArray<LoadGuardReason>;
}

export function gradeLoad(
  signals: LoadSignals,
  thresholds: LoadThresholds = DEFAULT_LOAD_THRESHOLDS,
): LoadGrade {
  const cpuFromLoad = gradeAbove(
    signals.sustainedCpuLoadRatio ?? null,
    thresholds.cpuElevatedRatio,
    Math.max(thresholds.cpuSevereRatio, thresholds.cpuElevatedRatio),
  );
  const cpuLevel =
    RANK[cpuFromLoad] > RANK[FROM_HOST[signals.pressure.cpu]]
      ? cpuFromLoad
      : FROM_HOST[signals.pressure.cpu];
  const graded: ReadonlyArray<readonly [LoadGuardReason, LoadGuardLevel]> = [
    ["memory", FROM_HOST[signals.pressure.memory]],
    [
      "eventLoop",
      gradeAbove(
        signals.eventLoopStallMs,
        EVENT_LOOP_STALL_ELEVATED_MS,
        EVENT_LOOP_STALL_SEVERE_MS,
      ),
    ],
    [
      "swap",
      gradeAbove(
        signals.swapGrowthBytesPerMinute,
        SWAP_GROWTH_ELEVATED_BYTES_PER_MINUTE,
        SWAP_GROWTH_SEVERE_BYTES_PER_MINUTE,
      ),
    ],
    // Raw load average alone is no guide (400 while an idle timer ran on time); only the
    // sustained floor across the sample window counts, against the configured ratios.
    ["cpu", cpuLevel],
    ["io", FROM_HOST[signals.pressure.io]],
    [
      "disk",
      gradeBelow(
        signals.diskFreeBytes ?? null,
        thresholds.diskElevatedBytes,
        thresholds.diskSevereBytes,
      ),
    ],
  ];
  const busy = graded
    .filter(([, level]) => level !== "calm")
    .toSorted(([, left], [, right]) => RANK[right] - RANK[left]);
  return {
    level: busy[0]?.[1] ?? "calm",
    reasons: busy.map(([reason]) => reason),
  };
}

export interface Waiter {
  readonly since: number;
  /** Arrival number: first come, first served even when two arrive in the same millisecond. */
  readonly order: number;
  readonly reason: LoadGuardReason;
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
  if (level === "elevated") return settings.pauseAt === "severe" && spaced;
  // Calm again: the waiting queue drains one at a time so the pressure does not return at once.
  return context.anyoneWaiting ? spaced : true;
}
