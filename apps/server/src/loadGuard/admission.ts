import type {
  HostPressure,
  HostPressureLevel,
  LoadGuardLevel,
  LoadGuardReason,
  LoadGuardSettings,
} from "@t3tools/contracts";

/*
 * Thresholds come from Krish's 16 GB Mac, which hosts the server next to many agents and builds:
 * server stalls (event-loop-stalls.ndjson, Dec 1 to 8) had a median of 5.4 s and 46 of 261 lasted
 * over 15 s, always with macOS memory pressure at warning or critical and swap growing by gigabytes
 * a minute. Load average was no guide (it passed 400 while a small idle process still ran on time),
 * so memory pressure, swap growth and the server's own stalls decide.
 */
const GiB = 1024 ** 3;
export const SWAP_GROWTH_ELEVATED_BYTES_PER_MINUTE = 1 * GiB;
export const SWAP_GROWTH_SEVERE_BYTES_PER_MINUTE = 3 * GiB;
export const EVENT_LOOP_STALL_ELEVATED_MS = 5_000;
export const EVENT_LOOP_STALL_SEVERE_MS = 15_000;
/** A stall explains the next start only while it is recent. */
export const EVENT_LOOP_STALL_MAX_AGE_MS = 2 * 60_000;

export interface LoadSignals {
  readonly pressure: Pick<HostPressure, "memory" | "cpu" | "io">;
  /** Null where swap cannot be read. */
  readonly swapGrowthBytesPerMinute: number | null;
  /** The longest recent stall of the server's own event loop; null when none. */
  readonly eventLoopStallMs: number | null;
}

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

export function gradeLoad(signals: LoadSignals): LoadGrade {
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
    ["cpu", FROM_HOST[signals.pressure.cpu]],
    ["io", FROM_HOST[signals.pressure.io]],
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
  if (
    settings.maxWaitMinutes > 0 &&
    context.waitingSince !== null &&
    now - context.waitingSince >= settings.maxWaitMinutes * 60_000
  ) {
    return true;
  }
  if (context.anyoneWaiting && !context.isOldestWaiter) return false;
  const spacingMs = settings.startSpacingSeconds * 1000;
  const spaced = context.lastAdmittedAt === null || now - context.lastAdmittedAt >= spacingMs;
  if (level === "severe") return false;
  if (level === "elevated") return settings.pauseAt === "severe" && spaced;
  // Calm again: the waiting queue drains one at a time so the pressure does not return at once.
  return context.anyoneWaiting ? spaced : true;
}
