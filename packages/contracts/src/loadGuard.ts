import * as Schema from "effect/Schema";

import { ForwardCompatibleOptional, NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";

/** How hard the machine is pressed, as far as starting new agent work is concerned. */
export const LoadGuardLevel = Schema.Literals(["calm", "elevated", "severe"]);
export type LoadGuardLevel = typeof LoadGuardLevel.Type;

/** Whether Tess may place helpers on a machine when a task names no machine. */
export const LoadGuardHelpersHere = Schema.Literals(["always", "whenAsked"]);
export type LoadGuardHelpersHere = typeof LoadGuardHelpersHere.Type;

export const LoadGuardReason = Schema.Literals([
  "memory",
  "cpu",
  "io",
  "swap",
  "eventLoop",
  "disk",
  /** The machine already runs as many helpers as its owner allows. */
  "helperLimit",
]);
export type LoadGuardReason = typeof LoadGuardReason.Type;

/** How a client words the reading behind a hold; it formats the number itself. */
export const LoadGuardMeasureUnit = Schema.Literals([
  "percentFree",
  "loadPerCore",
  "gibibytesFree",
  "gibibytesPerMinute",
]);
export type LoadGuardMeasureUnit = typeof LoadGuardMeasureUnit.Type;

export const LoadGuardMeasure = Schema.Struct({
  value: Schema.Number,
  unit: LoadGuardMeasureUnit,
});
export type LoadGuardMeasure = typeof LoadGuardMeasure.Type;

/** A run that has not started because the machine is busy. */
export const LoadGuardHeldRun = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  /** Server epoch milliseconds when it began waiting. */
  since: NonNegativeInt,
  /** What was busiest when it began waiting. */
  reason: LoadGuardReason,
  /** The reading that crossed its threshold, such as 4 GiB free, when the criterion measures one. */
  measure: ForwardCompatibleOptional(LoadGuardMeasure),
});
export type LoadGuardHeldRun = typeof LoadGuardHeldRun.Type;

export const LoadGuardState = Schema.Struct({
  enabled: Schema.Boolean,
  level: LoadGuardLevel,
  /** What is pressing the machine now, busiest first. */
  reasons: Schema.Array(LoadGuardReason),
  /** Waiting runs, oldest first. */
  held: Schema.Array(LoadGuardHeldRun),
});
export type LoadGuardState = typeof LoadGuardState.Type;

export const CALM_LOAD_GUARD_STATE: LoadGuardState = {
  enabled: true,
  level: "calm",
  reasons: [],
  held: [],
};

/** Nothing to show: not pressed, nothing waiting. Clients hold no state for it. */
export function isIdleLoadGuardState(state: LoadGuardState): boolean {
  return state.held.length === 0 && (state.level === "calm" || !state.enabled);
}

/** Where a waiting run shows up: the thread that owns it. */
export function loadGuardHeldRun(
  state: LoadGuardState | undefined,
  threadId: ThreadId,
): LoadGuardHeldRun | undefined {
  return state?.held.find((held) => held.threadId === threadId);
}

/**
 * RAM and CPU a machine keeps back for its other work; placed helpers may never use it.
 * Held in the machine's own settings (`loadGuard.reserve`) and reported to the coordinator.
 */
export const MachineReserve = Schema.Struct({
  memoryGb: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 4096 })),
  cpu: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 256 })),
});
export type MachineReserve = typeof MachineReserve.Type;

/** The reserve a machine keeps when its owner has not set one: 15% of RAM, at least 1 GB. */
export function defaultMachineReserve(memoryTotalGb: number | null): MachineReserve {
  return { memoryGb: Math.max(1, 0.15 * (memoryTotalGb ?? 0)), cpu: 0 };
}

/** Rough size of a job, used to keep every machine's reserve intact when placing and admitting it. */
export const JobClass = Schema.Literals(["light", "medium", "heavy"]);
export type JobClass = typeof JobClass.Type;

export const JOB_CLASS_COSTS: Readonly<
  Record<JobClass, { readonly memoryGb: number; readonly cpu: number }>
> = {
  light: { memoryGb: 0.5, cpu: 0.25 },
  medium: { memoryGb: 1.5, cpu: 0.75 },
  heavy: { memoryGb: 4, cpu: 2 },
};

export const LoadGuardStartNowInput = Schema.Struct({
  runId: RunId,
  /** The run's thread, so the server only records intent for a run that is queued or starting. */
  threadId: Schema.optional(ThreadId),
});
export type LoadGuardStartNowInput = typeof LoadGuardStartNowInput.Type;

export const LoadGuardStartNowResult = Schema.Struct({
  /** False when the run was not waiting, because it already started or ended. */
  released: Schema.Boolean,
});
export type LoadGuardStartNowResult = typeof LoadGuardStartNowResult.Type;
