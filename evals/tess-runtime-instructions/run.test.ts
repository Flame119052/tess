import { describe, expect, it } from "vite-plus/test";

import { TESS_RUNTIME_EVAL_CASES } from "./cases.ts";
import { gradeCase, parseResponse } from "./grader.ts";

describe("tess-runtime-instructions grader", () => {
  it("passes voice deep recall when a brief acknowledgement precedes the tool call", () => {
    const c = TESS_RUNTIME_EVAL_CASES.find((x) => x.id === "deep-recall-needed-history")!;
    const result = gradeCase(
      c,
      `<speak-direction>focused, quick</speak-direction>Let me check.\n<tool_call name="search_memory">{"query":"October database migration constraint"}</tool_call>`,
    );
    expect(result.pass).toBe(true);
    expect(result.parsed.preamble).toBe("Let me check.");
  });

  it("fails voice deep recall when there is no spoken acknowledgement before the tool call", () => {
    const c = TESS_RUNTIME_EVAL_CASES.find((x) => x.id === "deep-recall-needed-history")!;
    const result = gradeCase(
      c,
      `<tool_call name="search_memory">{"query":"October database migration constraint"}</tool_call>`,
    );
    expect(result.pass).toBe(false);
    expect(result.failures[0]).toContain("brief voice acknowledgement");
  });

  it("passes text graph history lookup with includeHistory=true and no spoken filler", () => {
    const c = TESS_RUNTIME_EVAL_CASES.find((x) => x.id === "deep-recall-needed-graph-history")!;
    const result = gradeCase(
      c,
      `<tool_call name="lookup_knowledge_graph">{"entity":"Maya","includeHistory":true}</tool_call>`,
    );
    expect(result.pass).toBe(true);
  });

  it("fails fast-path voice turn if it announces 'I remember' or makes an unnecessary tool call", () => {
    const c = TESS_RUNTIME_EVAL_CASES.find((x) => x.id === "fast-path-injected-answer")!;
    const announced = gradeCase(c, "I remember that Maya lives in Porto now.");
    expect(announced.pass).toBe(false);
    const overcalled = gradeCase(
      c,
      `Let me check.\n<tool_call name="search_memory">{"query":"Maya"}</tool_call>`,
    );
    expect(overcalled.pass).toBe(false);
    const clean = gradeCase(c, "She lives in Porto now.");
    expect(clean.pass).toBe(true);
  });

  it("parses tool calls with malformed JSON gracefully", () => {
    const parsed = parseResponse(`<tool_call name="lookup_timeline">{bad json</tool_call>`);
    expect(parsed.toolCalls).toEqual([{ name: "lookup_timeline", args: {} }]);
  });
});
