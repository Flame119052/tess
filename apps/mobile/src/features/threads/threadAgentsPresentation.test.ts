import { describe, expect, it } from "vite-plus/test";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  EnvironmentId,
  ThreadId,
  RuntimeRequestId,
  type OrchestrationV2SubagentWorkflow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  resolveNotificationOpenTarget,
  resolveSubagentRowPresentation,
  workflowRail,
} from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("leads with the result once the agent has settled", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "completed",
      progress: "Reading files",
      result: "Found two\n  problems",
    });

    expect(row.detail).toBe("Found two problems");
    expect(row.tone).toBe("completed");
    expect(row.statusLabel).toBe("Completed");
  });

  it("shows a Stop still owed to a linked environment over the old result", () => {
    const remoteChild = {
      environmentId: EnvironmentId.make("env-box"),
      threadId: ThreadId.make("thread-remote"),
      label: "Box",
      stoppedThere: false,
    };
    const subagent = {
      ...base,
      childThreadId: null,
      status: "completed" as const,
      progress: undefined,
      result: "Found two\n  problems",
      remoteChild,
    };

    const row = resolveSubagentRowPresentation(subagent);
    expect(row.statusLabel).toBe("Stop pending");
    expect(row.tone).toBe("working");
    expect(row.detail).toBe("Found two problems");

    for (const stoppedThere of [true, undefined] as const) {
      const settled = resolveSubagentRowPresentation({
        ...subagent,
        remoteChild: { ...remoteChild, stoppedThere },
      });
      expect(settled.statusLabel).toBe("Completed");
      expect(settled.tone).toBe("completed");
    }
    for (const status of ["interrupted", "cancelled"] as const) {
      const stopped = { ...subagent, status };
      expect(
        resolveSubagentRowPresentation({
          ...stopped,
          remoteChild: { ...remoteChild, stoppedThere: undefined },
        }).statusLabel,
      ).toBe("Stop pending");
      for (const child of [undefined, { ...remoteChild, stoppedThere: true }]) {
        expect(
          resolveSubagentRowPresentation({
            ...stopped,
            remoteChild: child,
          }).statusLabel,
        ).not.toBe("Stop pending");
      }
    }
  });

  it("surfaces a linked child's wait from the task projection, like a local child's", () => {
    const waitingOn = (kind: "user_input" | "command") => ({
      environmentId: EnvironmentId.make("env-box"),
      threadId: ThreadId.make("thread-remote"),
      label: "Box",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(kind),
        kind,
        createdAt: DateTime.makeUnsafe("2026-12-20T00:00:00Z"),
      },
    });
    const remote = { ...base, childThreadId: null, progress: undefined, result: null };

    expect(
      resolveSubagentRowPresentation({ ...remote, remoteChild: waitingOn("user_input") })
        .statusLabel,
    ).toBe("Needs input");
    expect(
      resolveSubagentRowPresentation({ ...remote, remoteChild: waitingOn("command") }).statusLabel,
    ).toBe("Needs approval");

    const approval = waitingOn("command");
    const asyncQuestion = { ...waitingOn("user_input").pendingRuntimeRequest, blocking: false };
    const overlap = resolveSubagentRowPresentation({
      ...remote,
      remoteChild: {
        ...approval,
        pendingRuntimeRequests: [approval.pendingRuntimeRequest, asyncQuestion],
      },
    });
    expect(overlap.statusLabel).toBe("Needs approval");
    expect(overlap.detail).toContain("Needs input");
    const stillRunning = resolveSubagentRowPresentation({
      ...remote,
      remoteChild: { ...approval, pendingRuntimeRequest: asyncQuestion },
    });
    expect(stillRunning.statusLabel).toBe("Working");
    expect(stillRunning.detail).toContain("Needs input");

    // An older peer that never projects the wait, and a settled task whose wait cleared,
    // both fall back to the plain status.
    const { pendingRuntimeRequest: _pending, ...olderPeerChild } = waitingOn("user_input");
    expect(
      resolveSubagentRowPresentation({ ...remote, remoteChild: olderPeerChild }).statusLabel,
    ).toBe("Working");
    expect(
      resolveSubagentRowPresentation({
        ...remote,
        status: "completed" as const,
        remoteChild: waitingOn("user_input"),
      }).statusLabel,
    ).toBe("Completed");
  });
});

describe("resolveNotificationOpenTarget", () => {
  const remoteChild = {
    environmentId: EnvironmentId.make("env-box"),
    threadId: ThreadId.make("thread-remote"),
    label: "Box",
  };
  const parent = EnvironmentId.make("env-parent");

  it("opens a linked-only child read-only through the parent, preserving the source", () => {
    const target = resolveNotificationOpenTarget({
      childThreadId: null,
      remoteChild,
      parentEnvironmentId: parent,
      ownConnection: () => undefined,
      isLinked: () => true,
    });
    expect(target?.environmentId).toEqual(EnvironmentId.make("env-box"));
    expect(target?.threadId).toEqual(ThreadId.make("thread-remote"));
    expect(target?.linked?.viaEnvironmentId).toEqual(parent);
    expect(target?.linked?.label).toBe("Box");
  });

  it("opens in place when this app is also connected to the child's machine", () => {
    const target = resolveNotificationOpenTarget({
      childThreadId: null,
      remoteChild,
      parentEnvironmentId: parent,
      ownConnection: (id) => (id === remoteChild.environmentId ? { connected: true } : undefined),
      isLinked: () => true,
    });
    expect(target?.linked).toBeUndefined();
    expect(target?.environmentId).toEqual(remoteChild.environmentId);
  });

  it("opens a local child in this environment and resolves nothing without a child", () => {
    const local = resolveNotificationOpenTarget({
      childThreadId: ThreadId.make("thread-local"),
      remoteChild: undefined,
      parentEnvironmentId: parent,
      ownConnection: () => undefined,
      isLinked: () => false,
    });
    expect(local).toEqual({
      environmentId: parent,
      threadId: ThreadId.make("thread-local"),
    });
    expect(
      resolveNotificationOpenTarget({
        childThreadId: null,
        remoteChild: undefined,
        parentEnvironmentId: parent,
        ownConnection: () => undefined,
        isLinked: () => false,
      }),
    ).toBeNull();
  });
});

type WorkflowAgent = OrchestrationV2SubagentWorkflow["agents"][number];

const workflowRailOf = (
  agents: ReadonlyArray<WorkflowAgent>,
  status: "running" | "completed" = "running",
) =>
  workflowRail(
    deriveWorkflowGroups(
      projectedSubagentsToRuntime([
        {
          id: "workflow",
          title: "Mobile Stop review",
          prompt: "",
          model: null,
          status,
          result: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:00:05.000Z"),
          workflow: {
            phases: [
              { index: 0, title: "Inspect" },
              { index: 1, title: "Verify" },
              { index: 2, title: "Report" },
            ],
            agents,
          },
        },
      ]),
    )[0]!,
  );

const agent = (
  index: number,
  phaseIndex: number | undefined,
  state: WorkflowAgent["state"],
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent => ({
  index,
  label: `agent ${index}`,
  state,
  ...(phaseIndex === undefined ? {} : { phaseIndex }),
  ...overrides,
});

describe("workflowRail", () => {
  it("keeps declared phases without agents and gives unphased agents a stop", () => {
    const rail = workflowRailOf([
      agent(1, 0, "completed"),
      agent(2, 1, "running"),
      agent(3, undefined, "queued"),
    ]);

    expect(rail.map((item) => [item.title, item.tone, item.members.length])).toEqual([
      ["Inspect", "completed", 1],
      ["Verify", "working", 1],
      ["Report", "queued", 0],
      ["Other", "queued", 1],
    ]);
  });
});
