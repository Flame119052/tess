import { describe, expect, it } from "@effect/vitest";

import {
  baselineToolDescriptions,
  evaluateToolDescriptions,
  syntheticTessReplayCases,
  withToolDescription,
} from "./TessRsiReplay.ts";
import { runResearcher, runReviewer, runScout, runSubmitter } from "./TessRsiRoles.ts";

const baseline = evaluateToolDescriptions({
  cases: syntheticTessReplayCases,
  descriptions: baselineToolDescriptions,
});

describe("TessRsiRoles", () => {
  it("Scout turns aggregate failures into a bounded brief without replay contents", () => {
    const brief = runScout(baseline);
    expect(brief.targetTools).toEqual([
      "get_current_time",
      "list_active_threads",
      "read_thread_summary",
    ]);
    expect(JSON.stringify(brief)).not.toContain("time-pos-1");
    expect(JSON.stringify(brief)).not.toContain("utterance");
  });

  it("Researcher creates diverse boundary and compaction variants", () => {
    const candidates = runResearcher({
      brief: runScout(baseline),
      baselineDescriptions: baselineToolDescriptions,
      maxVariants: 6,
    });
    expect(candidates).toHaveLength(6);
    expect(candidates.filter((entry) => entry.noveltyKey.startsWith("boundary:"))).toHaveLength(3);
    expect(candidates.filter((entry) => entry.noveltyKey.startsWith("compact:"))).toHaveLength(3);
  });

  it("Reviewer accepts measurable bounded improvements and rejects regressions", () => {
    const candidate = runResearcher({
      brief: runScout(baseline),
      baselineDescriptions: baselineToolDescriptions,
      maxVariants: 1,
    })[0]!;
    const descriptions = withToolDescription(
      baselineToolDescriptions,
      candidate.artifact.toolName,
      candidate.artifact.after,
    );
    const expensive = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions,
    });
    const heldout = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions,
      split: "heldout",
    });
    const accepted = runReviewer({
      candidate,
      gate: {
        accepted: true,
        stageReached: "review",
        reasons: [],
        failureClasses: [],
        scoreDelta: expensive.passRate - baseline.passRate,
        replaySetHash: "replay",
        scorerHash: "scorer",
        inputHash: "input",
      },
      baseline,
      expensive,
      baselineHeldout: evaluateToolDescriptions({
        cases: syntheticTessReplayCases,
        descriptions: baselineToolDescriptions,
        split: "heldout",
      }),
      heldout,
    });
    expect(accepted.verdict).toBe("accept");

    const rejected = runReviewer({
      candidate,
      gate: {
        accepted: false,
        stageReached: "review",
        reasons: [],
        failureClasses: [],
        scoreDelta: 0,
        replaySetHash: "replay",
        scorerHash: "scorer",
        inputHash: "input",
      },
      baseline,
      expensive: baseline,
      baselineHeldout: evaluateToolDescriptions({
        cases: syntheticTessReplayCases,
        descriptions: baselineToolDescriptions,
        split: "heldout",
      }),
      heldout,
    });
    expect(rejected.verdict).toBe("reject");
    expect(rejected.reasons).toContain("no measurable expensive-eval improvement");
  });

  it("Submitter only creates a pending owner-approval proposal", () => {
    const candidate = runResearcher({
      brief: runScout(baseline),
      baselineDescriptions: baselineToolDescriptions,
      maxVariants: 1,
    })[0]!;
    const proposal = runSubmitter({
      proposalId: "proposal-1",
      variantId: "variant-1",
      candidate,
      expensive: baseline,
      baseline,
      reviewer: { verdict: "accept", reasons: [] },
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    expect(proposal.status).toBe("pending");
    expect(proposal.requiresOwnerApproval).toBe(true);
    expect(proposal.approver).toBeNull();
    expect(proposal.rollbackCommand).toBe("tess-rsi rollback proposal-1");
  });
});
