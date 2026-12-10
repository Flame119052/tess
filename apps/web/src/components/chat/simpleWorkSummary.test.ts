import { describe, expect, it } from "vite-plus/test";

import {
  buildSimpleWorkSummaryLine,
  countWorkSteps,
  groupSimpleWorkStepLabels,
  simpleWorkStepLabel,
  workEntriesDurationMs,
} from "./simpleWorkSummary";

describe("buildSimpleWorkSummaryLine", () => {
  it("summarizes one step without files", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 1 })).toBe("Worked · 1 step");
  });

  it("summarizes steps and edited files", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 6, editedFileCount: 2 })).toBe(
      "Worked · 6 steps · edited 2 files",
    );
  });

  it("never claims steps that did not happen", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 0 })).toBe("Worked");
    expect(buildSimpleWorkSummaryLine({ stepCount: -2 })).toBe("Worked");
  });

  it("says how long the work took when the duration is known", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 5, durationMs: 120_000 })).toBe(
      "Worked for 2m 0s · 5 steps",
    );
    expect(buildSimpleWorkSummaryLine({ stepCount: 0, durationMs: 120_000 })).toBe(
      "Worked for 2m 0s",
    );
    expect(
      buildSimpleWorkSummaryLine({ stepCount: 2, editedFileCount: 1, durationMs: 0 }),
    ).toBe("Worked · 2 steps · edited 1 file");
  });

  it("counts steps so far while the work is still running", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 3, active: true })).toBe(
      "Working · 3 steps so far",
    );
    expect(buildSimpleWorkSummaryLine({ stepCount: 1, active: true })).toBe(
      "Working · 1 step so far",
    );
    expect(buildSimpleWorkSummaryLine({ stepCount: 0, active: true })).toBe("Working");
    expect(buildSimpleWorkSummaryLine({ stepCount: 2, active: true, durationMs: 120_000 })).toBe(
      "Working · 2 steps so far",
    );
  });
});

describe("countWorkSteps", () => {
  it("counts work done, not thinking", () => {
    expect(
      countWorkSteps([
        { itemType: "reasoning" },
        { tone: "thinking" },
        { itemType: "tool" },
        { tone: "tool" },
        {},
      ]),
    ).toBe(3);
    expect(countWorkSteps([])).toBe(0);
  });

  it("does not count notices, errors or answered questions as steps", () => {
    expect(
      countWorkSteps([
        { itemType: "command_execution", tone: "tool" },
        { itemType: "notification", tone: "info" },
        { itemType: "system_notice", tone: "info" },
        { itemType: "todo_list", tone: "info" },
        { tone: "error" },
        { itemType: "user_input_request", tone: "info", questionAnswer: { answers: {} } },
      ]),
    ).toBe(1);
  });
});

describe("workEntriesDurationMs", () => {
  it("measures from the first entry to the last", () => {
    expect(
      workEntriesDurationMs([
        { createdAt: "2026-12-10T10:00:00.000Z" },
        { createdAt: "2026-12-10T10:01:30.000Z" },
      ]),
    ).toBe(90_000);
  });

  it("leaves the duration out when it cannot be measured", () => {
    expect(workEntriesDurationMs([])).toBeUndefined();
    expect(workEntriesDurationMs([{ createdAt: "2026-12-10T10:00:00.000Z" }])).toBeUndefined();
    expect(
      workEntriesDurationMs([
        { createdAt: "2026-12-10T10:01:00.000Z" },
        { createdAt: "2026-12-10T10:00:00.000Z" },
      ]),
    ).toBeUndefined();
    expect(
      workEntriesDurationMs([{ createdAt: "not-a-date" }, { createdAt: "2026-12-10T10:00:00.000Z" }]),
    ).toBeUndefined();
  });
});

describe("simpleWorkStepLabel", () => {
  it("shortens absolute file paths", () => {
    expect(simpleWorkStepLabel("Edited /Users/krish/project/src/app.ts")).toBe("Edited app.ts");
  });

  it("hides raw command text", () => {
    expect(simpleWorkStepLabel("Ran printf 'hello' > /tmp/probe.txt")).toBe("Ran a command");
    expect(simpleWorkStepLabel("printf 'hello' > probe.txt")).toBe("Ran a command");
  });
  it("turns bare edit output into a friendly file-write label", () => {
    expect(simpleWorkStepLabel("notes.md")).toBe("Wrote notes.md");
  });
});

describe("groupSimpleWorkStepLabels", () => {
  it("collapses consecutive identical command steps", () => {
    expect(groupSimpleWorkStepLabels(["Ran a command", "Ran a command", "Read file"])).toEqual([
      { key: "0:Ran a command", label: "Ran 2 commands", count: 2 },
      { key: "1:Read file", label: "Read file", count: 1 },
    ]);
  });
});
