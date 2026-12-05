import { describe, expect, it } from "vite-plus/test";

import { callEvalCandidate, compareCallEval } from "./CallEval.ts";
import { DEFAULT_SCENE_THRESHOLDS } from "./SceneDecisionStats.ts";

describe("compareCallEval", () => {
  const baseline = { takes: 26, caught: 18, falseCalls: 3 };

  it("keeps a change that holds the calls he made and invents none", () => {
    const verdict = compareCallEval(baseline, { takes: 26, caught: 18, falseCalls: 3 });
    expect(verdict.keep).toBe(true);
    expect(verdict.reason).toContain("unchanged");
  });

  it("keeps a change that catches more or fires less", () => {
    expect(compareCallEval(baseline, { takes: 26, caught: 19, falseCalls: 3 }).keep).toBe(true);
    expect(compareCallEval(baseline, { takes: 26, caught: 18, falseCalls: 1 }).keep).toBe(true);
  });

  it("rolls back a change that loses a held-out call", () => {
    const verdict = compareCallEval(baseline, { takes: 26, caught: 17, falseCalls: 1 });
    expect(verdict.keep).toBe(false);
    expect(verdict.reason).toContain("held-out calls fell");
  });

  it("rolls back a change that invents a call", () => {
    const verdict = compareCallEval(baseline, { takes: 26, caught: 18, falseCalls: 4 });
    expect(verdict.keep).toBe(false);
    expect(verdict.reason).toContain("false calls rose");
  });

  it("keeps, unscored, when no grader answered or the set changed under it", () => {
    expect(compareCallEval(null, baseline).keep).toBe(true);
    expect(compareCallEval(baseline, null).keep).toBe(true);
    const moved = compareCallEval(baseline, { takes: 30, caught: 18, falseCalls: 3 });
    expect(moved.keep).toBe(true);
    expect(moved.reason).toContain("unscored");
  });

  it("sends the name-fusion table the grader thresholds, not the speak table", () => {
    const candidate = callEvalCandidate(DEFAULT_SCENE_THRESHOLDS);
    expect(Object.keys(candidate)).toEqual(["nameFusionThreshold"]);
    expect(candidate.nameFusionThreshold).toEqual(DEFAULT_SCENE_THRESHOLDS.name_fusion_threshold);
  });
});
