import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadListStatus,
  shouldRecedeThreadListRow,
  type ThreadListStatusInput,
} from "./threadStatus.ts";

function statusInput(overrides: Partial<ThreadListStatusInput> = {}): ThreadListStatusInput {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: {
      status: "running",
      activeRunId: null,
      activityStartedAt: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      lastErrorClass: null,
      lastErrorSource: null,
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    ...overrides,
  };
}

describe("resolveThreadListStatus", () => {
  it("reads a load-guard held run as queued, not working", () => {
    expect(resolveThreadListStatus(statusInput({ loadGuardQueued: true }))).toBe("queued");
    expect(resolveThreadListStatus(statusInput({ loadGuardQueued: false }))).toBe("working");
    expect(resolveThreadListStatus(statusInput())).toBe("working");
  });

  it("still surfaces an approval over a queued run", () => {
    expect(
      resolveThreadListStatus(statusInput({ loadGuardQueued: true, hasPendingApprovals: true })),
    ).toBe("approval");
  });

  it("recedes a queued row like a working one", () => {
    expect(
      shouldRecedeThreadListRow({
        status: "queued",
        isUnread: false,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(true);
  });
});
