// Admission guards: a wedged DellSSD holds remote-backed work, low disk denies
// heavy or cache work, and paid or wake routes default to a $0 allowance.

export const DEFAULT_PAID_ALLOWANCE_CENTS = 0;
export const DEFAULT_WAKE_ALLOWANCE_CENTS = 0;

export interface DellssdRiskInput {
  /** The watcher's `~/.dellssd/da-wedged` marker exists. */
  readonly wedgedMarkerPresent: boolean;
  /** A bounded probe of the backing storage blocked or timed out. */
  readonly probeBlocked: boolean;
}

export interface DellssdRisk {
  readonly atRisk: boolean;
  readonly reason: string;
}

export const evaluateDellssdRisk = (input: DellssdRiskInput): DellssdRisk => {
  if (input.probeBlocked) {
    return { atRisk: true, reason: "DellSSD probe blocked; holding remote-backed work" };
  }
  if (input.wedgedMarkerPresent) {
    return {
      atRisk: true,
      reason: "DellSSD wedged marker (da-wedged) present; holding remote-backed work",
    };
  }
  return { atRisk: false, reason: "DellSSD reachable" };
};

export type DiskLevel = "ok" | "warn" | "deny-heavy" | "halt-writes";

export interface DiskObservation {
  readonly level: DiskLevel;
  readonly admitHeavy: boolean;
  readonly admitLight: boolean;
  readonly reason: string;
}

const WARN_BELOW_GIB = 40;
const DENY_HEAVY_BELOW_GIB = 30;
const HALT_WRITES_BELOW_GIB = 20;
const RESUME_HEAVY_ABOVE_GIB = 35;
const RESUME_SAMPLES = 2;

export class DiskGuard {
  #heavyHeld = false;
  #healthySamples = 0;

  observe(freeGiB: number): DiskObservation {
    if (freeGiB < HALT_WRITES_BELOW_GIB) {
      this.#heavyHeld = true;
      this.#healthySamples = 0;
      return {
        level: "halt-writes",
        admitHeavy: false,
        admitLight: false,
        reason: `${freeGiB} GiB free is below the 20 GiB halt-writes floor`,
      };
    }
    if (freeGiB < DENY_HEAVY_BELOW_GIB) {
      this.#heavyHeld = true;
      this.#healthySamples = 0;
      return {
        level: "deny-heavy",
        admitHeavy: false,
        admitLight: true,
        reason: `${freeGiB} GiB free is below the 30 GiB heavy-work floor`,
      };
    }
    if (this.#heavyHeld) {
      if (freeGiB > RESUME_HEAVY_ABOVE_GIB) {
        this.#healthySamples += 1;
        if (this.#healthySamples >= RESUME_SAMPLES) {
          this.#heavyHeld = false;
          this.#healthySamples = 0;
        }
      } else {
        this.#healthySamples = 0;
      }
    }
    if (freeGiB < WARN_BELOW_GIB) {
      return {
        level: "warn",
        admitHeavy: !this.#heavyHeld,
        admitLight: true,
        reason: `${freeGiB} GiB free is below the 40 GiB warning band`,
      };
    }
    return {
      level: "ok",
      admitHeavy: !this.#heavyHeld,
      admitLight: true,
      reason: `${freeGiB} GiB free`,
    };
  }
}

export interface ReserveCheckInput {
  readonly freeGiB: number;
  readonly tempGiB: number;
  readonly rollbackGiB: number;
  readonly heavy: boolean;
}

/** Reserve the estimated temporary bytes plus the rollback copy before admitting a job. */
export const reserveCheck = (input: ReserveCheckInput): { readonly admitted: boolean } => {
  const needed = input.tempGiB + input.rollbackGiB;
  if (input.heavy && input.freeGiB < 30) return { admitted: false };
  return { admitted: input.freeGiB - needed >= 0 };
};

export type WorkerDiskLevel = "ok" | "warn" | "deny-new-work";

/** Worker scratch and backup targets start at 80% warn and 90% stop for new work. */
export const workerDiskAdmission = (usedPercent: number): WorkerDiskLevel => {
  if (usedPercent >= 90) return "deny-new-work";
  if (usedPercent >= 80) return "warn";
  return "ok";
};

export type PaidJobKind = "job" | "wake" | "retry" | "fallback" | "lease-renewal";

export interface PaidJobInput {
  readonly kind: PaidJobKind;
  readonly worker?: string;
  /** Worst-case estimate in cents, or null when the rate is unknown. */
  readonly estimatedCostCents: number | null;
  readonly allowanceCents?: number;
  /** An explicit bounded owner exception in cents; absent means no exception. */
  readonly exceptionCents?: number;
}

export interface PaidJobDecision {
  readonly admitted: boolean;
  readonly reservedCents: number;
  readonly reason: string;
}

/**
 * Gate fresh dispatch, timers and wakes, resumed sessions, retries, fallbacks
 * and lease renewals on an explicit allowance. The scheduler never silently
 * changes a job to a paid route: unknown rates queue, and any estimate above
 * allowance plus an explicit exception is denied with $0 reserved.
 */
export const admitPaidJob = (input: PaidJobInput): PaidJobDecision => {
  const fallbackAllowance =
    input.kind === "wake" ? DEFAULT_WAKE_ALLOWANCE_CENTS : DEFAULT_PAID_ALLOWANCE_CENTS;
  const allowance = input.allowanceCents ?? fallbackAllowance;
  if (input.estimatedCostCents === null) {
    return {
      admitted: false,
      reservedCents: 0,
      reason: "unknown rate; queued until usage is known or Krish grants a bounded exception",
    };
  }
  const ceiling = allowance + (input.exceptionCents ?? 0);
  if (input.estimatedCostCents > ceiling) {
    return {
      admitted: false,
      reservedCents: 0,
      reason: `${input.kind} estimate ${input.estimatedCostCents}c exceeds the approved ${ceiling}c allowance`,
    };
  }
  return {
    admitted: true,
    reservedCents: input.estimatedCostCents,
    reason: "within the approved allowance",
  };
};
