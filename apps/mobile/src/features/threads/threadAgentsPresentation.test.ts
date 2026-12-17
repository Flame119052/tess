import { describe, expect, it } from "vite-plus/test";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { EnvironmentId, ThreadId, type OrchestrationV2SubagentWorkflow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { resolveSubagentRowPresentation, workflowRail } from "./threadAgentsPresentation";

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
