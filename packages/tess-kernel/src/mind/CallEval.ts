import type { SceneState, SceneThresholds } from "./SceneDecisionStats.ts";

/**
 * One grade from the sealed Tess-call set: how many takes fired and how many of his hard negatives
 * did too. The set is read only to score a change; nothing here trains, tunes or edits it.
 */
export interface CallEvalScore {
  readonly takes: number;
  readonly caught: number;
  readonly falseCalls: number;
}

/** The name-fusion half of the scene thresholds, which is what the call set can grade. */
export interface CallEvalCandidate {
  readonly nameFusionThreshold: number;
  readonly scene: SceneState;
}

export const callEvalCandidate = (
  thresholds: SceneThresholds,
  scene: SceneState,
): CallEvalCandidate => ({
  nameFusionThreshold: thresholds.name_fusion_threshold[scene],
  scene,
});

export interface CallEvalVerdict {
  readonly keep: boolean;
  /** Why, in one line, for the review journal entry the owner reads. */
  readonly reason: string;
}

const pct = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;

const describe = (score: CallEvalScore) =>
  `${score.caught}/${score.takes} calls, ${score.falseCalls} false`;

/**
 * Keep the calibration unless it costs a call he made or invents a call he did not. Both are
 * read off the same takes, so an equal score on both is no evidence of harm and the change stands.
 */
export const compareCallEval = (
  baseline: CallEvalScore | null,
  candidate: CallEvalScore | null,
): CallEvalVerdict => {
  if (baseline === null || candidate === null)
    return { keep: true, reason: "unscored: no call-eval grader was reachable" };
  if (baseline.takes !== candidate.takes)
    return { keep: true, reason: "unscored: the grader changed its take count mid-dream" };
  const missed = baseline.caught - candidate.caught;
  const invented = candidate.falseCalls - baseline.falseCalls;
  if (missed > 0)
    return {
      keep: false,
      reason: `held-out calls fell from ${pct(baseline.caught, baseline.takes)}% to ${pct(candidate.caught, candidate.takes)}% (${describe(candidate)})`,
    };
  if (invented > 0)
    return {
      keep: false,
      reason: `held-out false calls rose from ${baseline.falseCalls} to ${candidate.falseCalls} (${describe(candidate)})`,
    };
  if (missed === 0 && invented === 0)
    return { keep: true, reason: `held-out unchanged (${describe(candidate)})` };
  return {
    keep: true,
    reason: `held-out improved to ${describe(candidate)} from ${describe(baseline)}`,
  };
};
