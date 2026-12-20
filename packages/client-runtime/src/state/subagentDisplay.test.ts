import { describe, expect, it } from "vite-plus/test";

import {
  cancelTaskErrorMessage,
  delegateTaskErrorMessage,
  isSubagentResultNotDelivered,
  isSubagentStopPending,
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
  subagentResultNotDeliveredLabel,
  subagentStopPendingLabel,
} from "./subagentDisplay.js";

describe("subagent stop pending", () => {
  it("is shown only while the linked environment has not acknowledged the Stop", () => {
    expect(isSubagentStopPending({ stoppedThere: false })).toBe(true);
    expect(isSubagentStopPending({ stoppedThere: true })).toBe(false);
    expect(isSubagentStopPending({})).toBe(false);
    expect(isSubagentStopPending(undefined)).toBe(false);
    for (const status of ["cancelled", "interrupted"] as const) {
      expect(isSubagentStopPending({}, status)).toBe(true);
      expect(isSubagentStopPending({ stoppedThere: true }, status)).toBe(false);
      expect(isSubagentStopPending(undefined, status)).toBe(false);
    }
    expect(subagentStopPendingLabel()).toBe("Stop pending");
  });
});

describe("launch and stop error messages", () => {
  const launchError = (reason: string) => ({
    _tag: "OrchestrationV2DelegateTaskError",
    reason,
    cause: new Error("raw internal cause with secrets"),
  });

  it("maps contract reasons to actionable text without the raw cause", () => {
    expect(delegateTaskErrorMessage(launchError("invalid-request"))).toContain(
      "cannot start there",
    );
    expect(delegateTaskErrorMessage(launchError("unavailable"))).toContain("No machine can take");
    expect(delegateTaskErrorMessage(launchError("launch-failed"))).toContain("Failed to start");
    expect(delegateTaskErrorMessage(new Error("boom"))).toContain("Failed to start");
    expect(delegateTaskErrorMessage(launchError("unavailable"))).not.toContain("secrets");
  });

  it("maps stop reasons without the raw cause", () => {
    const stopError = (reason: string) => ({
      _tag: "OrchestrationV2CancelTaskError",
      reason,
      cause: new Error("raw internal cause with secrets"),
    });
    expect(cancelTaskErrorMessage(stopError("not-running"))).toContain("already stopped");
    expect(cancelTaskErrorMessage(stopError("unavailable"))).toContain("cannot be stopped");
    expect(cancelTaskErrorMessage(stopError("stop-failed"))).toContain("Could not stop");
    expect(cancelTaskErrorMessage(stopError("stop-failed"))).not.toContain("secrets");
    expect(cancelTaskErrorMessage(undefined)).toContain("Could not stop");
  });
});

describe("subagent result not delivered", () => {
  it("marks a finished or stopped run whose result could not be brought back", () => {
    const undelivered = { resultNotDelivered: "No project here has this repository." };
    expect(isSubagentResultNotDelivered(undelivered, "completed")).toBe(true);
    expect(isSubagentResultNotDelivered(undelivered, "cancelled")).toBe(true);
    expect(isSubagentResultNotDelivered(undelivered, "interrupted")).toBe(true);
    expect(isSubagentResultNotDelivered(undelivered, "failed")).toBe(false);
    expect(isSubagentResultNotDelivered(undelivered, "running")).toBe(false);
    expect(isSubagentResultNotDelivered({}, "completed")).toBe(false);
    expect(isSubagentResultNotDelivered(undefined, "completed")).toBe(false);
    expect(isSubagentResultNotDelivered(null, "completed")).toBe(false);
    expect(subagentResultNotDeliveredLabel("completed")).toBe("Finished · result not brought back");
    expect(subagentResultNotDeliveredLabel("cancelled")).toBe("Stopped · result not brought back");
    expect(subagentResultNotDeliveredLabel("interrupted")).toBe(
      "Stopped · result not brought back",
    );
    expect(subagentResultNotDeliveredLabel(undefined)).toBe("Finished · result not brought back");
  });
});

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("cuts long previews without splitting a grapheme", () => {
    const preview = (prefix: string, grapheme: string) =>
      subagentDetailPreview({
        status: "running",
        progress: `${prefix}${grapheme}${"x".repeat(9)}`,
      });
    expect(preview("a".repeat(278), "🇺🇸")).toBe(`${"a".repeat(278)}…`);
    expect(preview("a".repeat(276), "👩‍💻")).toBe(`${"a".repeat(276)}…`);
    expect(preview("a".repeat(279), "e\u0301")).toBe(`${"a".repeat(279)}…`);
  });
});

describe("subagent card text", () => {
  it("drops Markdown syntax and keeps the words", () => {
    const result =
      "Summary.\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`\n- see [docs](https://a.dev)";
    const text = "Summary. Follow-up Result: fixed all of snake_case see docs";
    expect(subagentCardDetail(result)).toBe(text);
    expect(subagentCardPreview({ status: "completed", result })).toBe(text);
    expect(subagentCardPreview({ status: "running", progress: "_Reading_ files" })).toBe(
      "Reading files",
    );
  });

  it("keeps characters that are not Markdown syntax", () => {
    for (const literal of [
      "The parser treats # as a comment marker.",
      "Issue #12: 2 * 3 * 4 = 24 and a*b*c",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Renamed my_var_name in __init__.py and _private_ones",
    ]) {
      expect(subagentCardDetail(literal)).toBe(literal);
      expect(subagentCardPreview({ status: "completed", result: literal })).toBe(literal);
    }
    expect(subagentCardDetail("**Added** `__init__.py` under `src/**/*.ts`")).toBe(
      "Added __init__.py under src/**/*.ts",
    );
  });

  it("hides the placeholder a child task ends with", () => {
    const result = "Child task ended with status completed";
    expect(subagentCardDetail(result)).toBeNull();
    expect(subagentCardPreview({ status: "completed", result })).toBeNull();
  });
});
