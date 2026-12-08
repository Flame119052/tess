import { describe, expect, it } from "vite-plus/test";

import {
  buildSimpleWorkSummaryLine,
  groupSimpleWorkStepLabels,
  simpleWorkStepLabel,
} from "./simpleWorkSummary";

describe("buildSimpleWorkSummaryLine", () => {
  it("summarizes one step without files", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 1 })).toBe("Took 1 step");
  });

  it("summarizes steps and edited files", () => {
    expect(buildSimpleWorkSummaryLine({ stepCount: 6, editedFileCount: 2 })).toBe(
      "Took 6 steps · edited 2 files",
    );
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
