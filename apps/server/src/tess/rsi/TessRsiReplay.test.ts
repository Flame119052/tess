import { describe, expect, it } from "@effect/vitest";

import {
  baselineToolDescriptions,
  evaluateToolDescriptions,
  syntheticTessReplayCases,
  withToolDescription,
} from "./TessRsiReplay.ts";

describe("TessRsiReplay", () => {
  it("contains 52 synthetic cases split into cheap, expensive, and heldout partitions", () => {
    expect(syntheticTessReplayCases).toHaveLength(52);
    expect(syntheticTessReplayCases.filter((entry) => entry.split === "cheap")).toHaveLength(8);
    expect(syntheticTessReplayCases.filter((entry) => entry.split === "expensive")).toHaveLength(
      31,
    );
    expect(syntheticTessReplayCases.filter((entry) => entry.split === "heldout")).toHaveLength(13);
    expect(new Set(syntheticTessReplayCases.map((entry) => entry.id)).size).toBe(52);
    expect(syntheticTessReplayCases.every((entry) => entry.passChecks.length > 0)).toBe(true);
    const cheapIds = syntheticTessReplayCases.flatMap((entry) =>
      entry.split === "cheap" ? [entry.id] : [],
    );
    expect(cheapIds).toEqual(expect.arrayContaining(["time-neg-1", "list-neg-1", "summary-neg-1"]));
  });

  it("scores the baseline deterministically and finds boundary failures", () => {
    const first = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions: baselineToolDescriptions,
    });
    const second = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions: baselineToolDescriptions,
    });
    expect(first).toEqual(second);
    expect(first.passRate).toBeGreaterThan(0.5);
    expect(first.passRate).toBeLessThan(1);
    expect(first.failureClasses).toEqual([
      "negative-boundary:get_current_time",
      "negative-boundary:list_active_threads",
      "negative-boundary:read_thread_summary",
    ]);
  });

  it("improves negative-boundary cases when a description states its limits", () => {
    const baseline = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions: baselineToolDescriptions,
    });
    const improved = evaluateToolDescriptions({
      cases: syntheticTessReplayCases,
      descriptions: withToolDescription(
        baselineToolDescriptions,
        "get_current_time",
        `${baselineToolDescriptions.get_current_time} Do not use it to list active threads, inspect a specific thread, report thread status, read thread messages, or list project threads.`,
      ),
    });
    expect(improved.passedCases).toBeGreaterThan(baseline.passedCases);
    expect(improved.failureClasses).not.toContain("negative-boundary:get_current_time");
  });
});
