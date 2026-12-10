import type { ProviderApprovalOption } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  approvalKindLabel,
  DEFAULT_APPROVAL_OPTIONS,
  plainApprovalLabel,
  resolveApprovalOptions,
} from "./approvalWording.ts";

function option(
  decision: ProviderApprovalOption["decision"],
  label: string,
): ProviderApprovalOption {
  return { decision, label };
}

describe("plainApprovalLabel", () => {
  it("turns provider labels into plain choices", () => {
    expect(plainApprovalLabel(option("accept", "Approve"), true, mFallback)).toBe("Allow once");
    expect(plainApprovalLabel(option("accept", "Approve"), false, mFallback)).toBe("Allow");
    expect(plainApprovalLabel(option("decline", "Decline"), true, mFallback)).toBe("Deny");
    expect(plainApprovalLabel(option("cancel", "Cancel"), true, mFallback)).toBe("Deny and stop");
    for (const label of ["Always allow this session", "Allow for this session"]) {
      expect(plainApprovalLabel(option("acceptForSession", label), true, mFallback)).toBe(
        "Allow for this session",
      );
    }
  });

  it("keeps the provider's own wording", () => {
    expect(plainApprovalLabel(option("accept", "Always allow Safari"), true, mFallback)).toBe(
      "Always allow Safari",
    );
  });

  it("normalizes the plain words T3's own adapters send", () => {
    expect(plainApprovalLabel(option("accept", "Allow"), true, mFallback)).toBe("Allow once");
    expect(plainApprovalLabel(option("accept", "Allow once"), false, mFallback)).toBe("Allow");
    expect(plainApprovalLabel(option("decline", "Deny"), true, mFallback)).toBe("Deny");
    expect(plainApprovalLabel(option("cancel", "Deny and stop"), true, mFallback)).toBe(
      "Deny and stop",
    );
  });
});

describe("DEFAULT_APPROVAL_OPTIONS", () => {
  it("offers the plain choices least permissive first", () => {
    expect(DEFAULT_APPROVAL_OPTIONS.map((item) => mFallback(item.label))).toEqual([
      "Deny and stop",
      "Deny",
      "Allow for this session",
      "Allow once",
    ]);
  });
});

describe("resolveApprovalOptions", () => {
  it("uses the plain defaults when the provider sends none", () => {
    expect(resolveApprovalOptions(undefined, mFallback)).toEqual([
      { decision: "cancel", label: "Deny and stop" },
      { decision: "decline", label: "Deny" },
      { decision: "acceptForSession", label: "Allow for this session" },
      { decision: "accept", label: "Allow once" },
    ]);
  });

  it("says Allow once only when the agent will ask again later", () => {
    const once = resolveApprovalOptions(
      [option("decline", "Decline"), option("accept", "Approve")],
      mFallback,
    );
    expect(once.map((item) => item.label)).toEqual(["Deny", "Allow"]);

    const session = resolveApprovalOptions(
      [
        option("decline", "Decline"),
        option("acceptForSession", "Always allow this session"),
        option("accept", "Approve"),
      ],
      mFallback,
    );
    expect(session.map((item) => item.label)).toEqual([
      "Deny",
      "Allow for this session",
      "Allow once",
    ]);
  });
});

describe("approvalKindLabel", () => {
  it("names what the approval is about in plain words", () => {
    expect(approvalKindLabel("command", mFallback)).toBe("Command approval");
    expect(approvalKindLabel("file-change", mFallback)).toBe("File change approval");
    expect(approvalKindLabel("file-read", mFallback)).toBe("File read approval");
    expect(approvalKindLabel("permission", mFallback)).toBe("App permission approval");
    expect(approvalKindLabel("mcp-elicitation", mFallback)).toBe("App access approval");
  });
});
