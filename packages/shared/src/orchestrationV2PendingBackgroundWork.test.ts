import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  deriveBlockedOnThreadWait,
  deriveParentBlockedOnChildWait,
  derivePendingBackgroundWork,
  deriveRunningSubagentCount,
  monitorHoldsWakeCompletion,
  type BlockedOnChildWaitSubagent,
} from "./orchestrationV2PendingBackgroundWork.ts";

describe("backgroundWorkHoldsCompletion", () => {
  it.each([
    ["a dev server", false, [{ taskId: "dev", kind: "command" }]],
    ["a command the agent waits on", true, [{ taskId: "tests", kind: "command", awaited: true }]],
    ["a subagent", true, [{ taskId: "review", kind: "subagent" }]],
  ] as const)("with %s pending, holds completion: %s", (_case, holds, tasks) => {
    expect(backgroundWorkHoldsCompletion(tasks)).toBe(holds);
  });
});

describe("derivePendingBackgroundWork", () => {
  it("takes each subagent item's instance from its joined owner", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [
        {
          id: "owned-item",
          owningProviderInstanceId: owner,
          type: "subagent",
          status: "running",
          title: null,
        },
        { id: "unknown-item", type: "subagent", status: "running", title: null },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "owned-item", kind: "subagent", providerInstanceId: owner },
      { taskId: "unknown-item", kind: "subagent" },
    ]);
  });

  it("takes a roster subagent's instance from its owning provider thread", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: ProviderThreadId.make("pt-owner"),
          providerInstanceId: owner,
          pendingBackgroundTasks: [
            {
              taskId: "roster-item",
              kind: "subagent",
              providerInstanceId: ProviderInstanceId.make("other"),
            },
          ],
        },
      ],
      turnItems: [],
    });
    expect(tasks).toEqual([{ taskId: "roster-item", kind: "subagent", providerInstanceId: owner }]);
  });

  it("returns empty while the latest run is not settled", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: null,
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([]);
  });

  it("does not keep a settled parent waiting for an idle child", () => {
    expect(
      derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [{ id: "idle-child", type: "subagent", status: "idle", title: "Review" }],
      }),
    ).toEqual([]);
  });

  it("returns pending work when the latest run is waiting (post-success, pre-checkpoint)", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "npm test", kind: "command" }]);
  });

  it("excludes rolled_back items when the latest run is waiting", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
        { id: "run-2" as never, ordinal: 2, status: "waiting" },
      ],
      turnItems: [
        {
          id: "item-old" as never,
          type: "command_execution",
          status: "running",
          title: "from rolled-back run",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-old" },
          input: "sleep 99",
        },
        {
          id: "item-new" as never,
          type: "command_execution",
          status: "running",
          title: "still pending",
          runId: "run-2",
          nativeItemRef: { nativeId: "cmd-new" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "cmd-new",
        description: "still pending",
        kind: "command",
      },
    ]);
  });

  it("includes nonterminal turn items and excludes completed ones", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
        {
          id: "item-2" as never,
          type: "command_execution",
          status: "completed",
          title: "done",
          nativeItemRef: { nativeId: "cmd-2" },
          input: "echo done",
        },
      ],
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "npm test", kind: "command" }]);
  });

  it("excludes Grok persistent monitors", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "dynamic_tool",
          status: "running",
          title: "monitor logs",
          nativeItemRef: { nativeId: "mon-1" },
          input: { persistent: true, command: "tail -f" },
        },
        {
          id: "item-2" as never,
          type: "dynamic_tool",
          status: "running",
          title: "finite monitor",
          nativeItemRef: { nativeId: "mon-2" },
          input: { persistent: false, command: "sleep 5" },
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "mon-2", description: "finite monitor", kind: "background_task" },
    ]);
  });

  it("does not reclassify an older active run as background work", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "provider-task", kind: "background_task" }],
        },
      ],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "running" },
        { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      ],
      turnItems: [
        {
          id: "item-active" as never,
          type: "command_execution",
          status: "running",
          title: "foreground work",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-active" },
          input: "vp check",
        },
      ],
    });

    expect(tasks).toEqual([]);
  });
});

describe("derivePendingBackgroundWork kinds", () => {
  it("keeps the roster's kinds and names turn items by their type", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [
            { taskId: "bash", kind: "command" },
            { taskId: "tests", kind: "command", awaited: true },
            { taskId: "watch", kind: "monitor" },
            { taskId: "workflow", kind: "background_task" },
            {
              taskId: "followup",
              kind: "subagent",
              description: "Review src/math.ts",
              childThreadId: "thread:child" as never,
            },
          ],
        },
      ],
      turnItems: [
        {
          id: "item-sub" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          nativeItemRef: { nativeId: "sub" },
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-followup" as never,
          type: "subagent",
          status: "waiting",
          title: "Review src/math.ts",
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-other" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          childThreadId: "thread:other" as never,
        },
        {
          id: "item-cmd" as never,
          type: "command_execution",
          status: "running",
          title: null,
          nativeItemRef: { nativeId: "cmd" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "bash", kind: "command" },
      { taskId: "tests", kind: "command", awaited: true },
      { taskId: "watch", kind: "monitor" },
      { taskId: "workflow", kind: "background_task" },
      {
        taskId: "followup",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:child",
      },
      {
        taskId: "item-sub-other",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:other",
      },
      { taskId: "cmd", description: "npm test", kind: "command" },
    ]);
  });

  describe("pull request watches", () => {
    const watch = {
      startedAt: "2026-10-05T00:00:00.000Z",
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-10-05T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const link = (
      number: number,
      extra: {
        source?: "agent" | "stack-dismissed";
        watched?: boolean;
        state?: "open" | "closed" | "merged";
      },
    ) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: extra.source ?? "agent",
      snapshot: extra.state === undefined ? null : { state: extra.state },
      ...(extra.watched === false ? {} : { watch }),
    });
    const pullRequests = [
      link(1, {}),
      link(2, { watched: false }),
      link(3, { source: "stack-dismissed" }),
      link(4, { state: "merged" }),
      link(5, { state: "closed" }),
    ];

    it("keeps a settled run waiting on each visible watch, as an awaited monitor", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests,
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#4",
          description: "Watching pull request #4",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#5",
          description: "Watching pull request #5",
          kind: "monitor",
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("keeps watching after a rewind while dropping the rolled-back run's work", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-2" as never, ordinal: 2, status: "rolled_back" },
        providerThreads: [
          {
            id: "pt-1" as never,
            pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
          },
        ],
        turnItems: [
          {
            id: "item-1" as never,
            type: "command_execution",
            status: "running",
            title: "abandoned",
            runId: "run-2",
            nativeItemRef: { nativeId: "cmd-1" },
            input: "sleep 99",
          },
        ],
        pullRequests: [link(1, { state: "open" })],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("stops a watch whose checks all finished from holding the thread, while still listing it", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, passed: true, checksPending: false } }],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(false);
      // Unlike a monitor that wakes per line, it lets a comment wake's run complete too.
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: tasks,
        }),
      ).toBe(false);
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: [...tasks, { taskId: "tail", kind: "monitor" }],
        }),
      ).toBe(true);

      const running = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, checksPending: true } }],
      });
      expect(backgroundWorkHoldsCompletion(running)).toBe(true);

      // Its watch has yet to wake the agent with the merge, so settling on merge waits for it.
      const merged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "merged" }),
            watch: { ...watch, passed: true, checksPending: false },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(merged)).toBe(true);

      const untilMerged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "open" }),
            watch: { ...watch, passed: true, checksPending: false, until: "merged" as const },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(untilMerged)).toBe(true);
    });
  });
});

describe("deriveRunningSubagentCount", () => {
  it("counts active subagent items while the parent run is active", () => {
    const input = {
      latestRun: { id: "run-1" as never, ordinal: 1, status: "running" as const },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" as const }],
        },
      ],
      turnItems: [
        {
          id: "sub-1",
          type: "subagent" as const,
          status: "running" as const,
          title: "Audit A",
          childThreadId: "thread:child-a" as never,
        },
        {
          id: "sub-2",
          type: "subagent" as const,
          status: "pending" as const,
          title: "Audit B",
          childThreadId: "thread:child-b" as never,
        },
        {
          id: "sub-idle",
          type: "subagent" as const,
          status: "idle" as const,
          title: "Idle child",
          childThreadId: "thread:child-idle" as never,
        },
        {
          id: "sub-done",
          type: "subagent" as const,
          status: "completed" as const,
          title: "Done child",
          childThreadId: "thread:child-done" as never,
        },
        {
          id: "cmd-run",
          type: "command_execution" as const,
          status: "running" as const,
          title: "vp test",
        },
      ],
    };

    expect(derivePendingBackgroundWork(input)).toEqual([]);
    expect(deriveRunningSubagentCount(input)).toBe(2);
  });

  it("dedupes provider-thread roster subagents and follow-ups sharing a child thread", () => {
    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
        activeProviderThreadId: "pt-active",
        providerThreads: [
          {
            id: "pt-active" as never,
            pendingBackgroundTasks: [
              { taskId: "native-1", kind: "subagent" },
              { taskId: "native-only", kind: "subagent" },
              { taskId: "watch-1", kind: "monitor" },
            ],
          },
          {
            id: "pt-inactive" as never,
            pendingBackgroundTasks: [{ taskId: "stale-sub", kind: "subagent" }],
          },
        ],
        turnItems: [
          {
            id: "item-native-1",
            type: "subagent",
            status: "running",
            title: "Subagent 1",
            nativeItemRef: { nativeId: "native-1" },
            childThreadId: "thread:child-1" as never,
          },
          {
            id: "item-followup-1",
            type: "subagent",
            status: "waiting",
            title: "Subagent 1 follow-up",
            childThreadId: "thread:child-1" as never,
          },
          {
            id: "item-remote",
            type: "subagent",
            status: "running",
            title: "Remote child",
            childThreadId: null,
          },
        ],
      }),
    ).toBe(3);
  });

  it("returns 0 when the latest run is rolled back and skips items from rolled-back runs", () => {
    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
        providerThreads: [
          {
            id: "pt-1" as never,
            pendingBackgroundTasks: [{ taskId: "stale-bg", kind: "subagent" }],
          },
        ],
        turnItems: [
          {
            id: "item-rewound",
            type: "subagent",
            status: "running",
            title: "Rewound",
            runId: "run-1",
          },
        ],
      }),
    ).toBe(0);

    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-2" as never, ordinal: 2, status: "running" },
        runs: [
          { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
          { id: "run-2" as never, ordinal: 2, status: "running" },
        ],
        providerThreads: [],
        turnItems: [
          {
            id: "item-rewound",
            type: "subagent",
            status: "running",
            title: "Rewound",
            runId: "run-1",
          },
          {
            id: "item-live",
            type: "subagent",
            status: "running",
            title: "Live",
            runId: "run-2",
          },
        ],
      }),
    ).toBe(1);
  });
});

describe("deriveParentBlockedOnChildWait", () => {
  const parentThreadId = ThreadId.make("thread:parent");
  const childThreadId = ThreadId.make("thread:child");
  const otherThreadId = ThreadId.make("thread:other");
  const parentRunId = RunId.make("run:parent");
  const earlierParentRunId = RunId.make("run:parent-earlier");
  const childRunId = RunId.make("run:child");
  const otherRunId = RunId.make("run:other");
  const taskId = NodeId.make("task:child");
  const otherTaskId = NodeId.make("task:other");

  const subagent = (
    overrides: Partial<BlockedOnChildWaitSubagent> = {},
  ): BlockedOnChildWaitSubagent => ({
    id: taskId,
    threadId: parentThreadId,
    origin: "app_owned",
    runId: parentRunId,
    childThreadId,
    status: "pending",
    completionWake: "settled_only",
    ...overrides,
  });

  // Only the fields the derivation reads; the rest of a turn item is irrelevant here.
  const turnItems = (items: ReadonlyArray<unknown>): ReadonlyArray<OrchestrationV2TurnItem> =>
    items as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

  const runningShell = {
    type: "command_execution",
    status: "running",
    runId: parentRunId,
    toolName: null,
    input: "vp run dev",
  };

  const blocked = (
    input: Partial<Parameters<typeof deriveParentBlockedOnChildWait>[0]> = {},
  ): boolean =>
    deriveParentBlockedOnChildWait({
      parentThreadId,
      activeRun: { id: parentRunId, status: "running" },
      turnItems: [],
      subagents: [subagent()],
      childThreadId,
      childRunId,
      delegatedTaskId: taskId,
      ...input,
    });

  it("is blocked on the exact child of a running delegate_task wait, despite a running shell", () => {
    expect(
      blocked({
        turnItems: turnItems([
          runningShell,
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "delegate_task",
            input: { mode: "wait", task: "Review the diff" },
          },
        ]),
      }),
    ).toBe(true);
  });

  it("is blocked on the exact thread and run of a running t3_thread_wait, despite a running shell", () => {
    expect(
      blocked({
        // An async delegation the parent later waits on with t3_thread_wait.
        subagents: [subagent({ completionWake: "always" })],
        turnItems: turnItems([
          runningShell,
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: { threadId: childThreadId, runId: childRunId },
          },
        ]),
      }),
    ).toBe(true);
    // A follow-up run carries no delegated task id; the wait naming this thread is the proof.
    expect(
      blocked({
        delegatedTaskId: undefined,
        turnItems: turnItems([
          {
            type: "dynamic_tool",
            status: "waiting",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: { threadId: childThreadId },
          },
        ]),
      }),
    ).toBe(true);
  });

  it("is blocked when a later parent run waits on a child delegated by an earlier run", () => {
    expect(
      blocked({
        delegatedTaskId: undefined,
        subagents: [subagent({ runId: earlierParentRunId, completionWake: "always" })],
        turnItems: turnItems([
          {
            type: "dynamic_tool",
            status: "waiting",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: { threadId: childThreadId },
          },
        ]),
      }),
    ).toBe(true);
  });

  it("exempts only the waited-on child, not a concurrent async sibling", () => {
    const turnItemsFixture = turnItems([
      {
        type: "dynamic_tool",
        status: "running",
        runId: parentRunId,
        toolName: "delegate_task",
        input: { mode: "wait", task: "Review the diff" },
      },
    ]);
    const subagents = [
      // This child: delegated async earlier in the same parent run.
      subagent({ completionWake: "always" }),
      // The sibling the blocking delegate_task is waiting on.
      subagent({
        id: otherTaskId,
        childThreadId: otherThreadId,
        completionWake: "settled_only",
      }),
    ];
    expect(blocked({ turnItems: turnItemsFixture, subagents })).toBe(false);
    expect(
      blocked({
        turnItems: turnItemsFixture,
        subagents,
        childThreadId: otherThreadId,
        childRunId: otherRunId,
        delegatedTaskId: otherTaskId,
      }),
    ).toBe(true);
  });

  it.each([
    ["the delegate wait completed", "completed", "delegate_task", { mode: "wait" }],
    ["the thread wait completed", "completed", "t3_thread_wait", { threadId: childThreadId }],
    [
      "the thread wait names another run",
      "running",
      "t3_thread_wait",
      { threadId: childThreadId, runId: otherRunId },
    ],
  ] as const)("is not blocked when %s", (_name, status, toolName, input) => {
    expect(
      blocked({
        turnItems: turnItems([
          { type: "dynamic_tool", status, runId: parentRunId, toolName, input },
        ]),
      }),
    ).toBe(false);
  });

  it("is not blocked when the parent run is no longer live or the task is from an earlier run", () => {
    const turnItemsFixture = turnItems([
      {
        type: "dynamic_tool",
        status: "running",
        runId: parentRunId,
        toolName: "delegate_task",
        input: { mode: "wait" },
      },
    ]);
    expect(
      blocked({ turnItems: turnItemsFixture, activeRun: { id: parentRunId, status: "completed" } }),
    ).toBe(false);
    expect(
      blocked({
        turnItems: turnItemsFixture,
        subagents: [subagent({ runId: earlierParentRunId })],
      }),
    ).toBe(false);
    expect(
      blocked({ turnItems: turnItemsFixture, subagents: [subagent({ status: "completed" })] }),
    ).toBe(false);
  });

  it("is not blocked by a wait on an unrelated thread", () => {
    expect(
      blocked({
        turnItems: turnItems([
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: { threadId: otherThreadId, runId: childRunId },
          },
        ]),
      }),
    ).toBe(false);
  });

  it("has no proof when the delegation recorded no wake mode, the run names no/other task, or the call was not a wait", () => {
    const delegateWait = turnItems([
      {
        type: "dynamic_tool",
        status: "running",
        runId: parentRunId,
        toolName: "delegate_task",
        input: { mode: "wait" },
      },
    ]);
    const noWakeMode: BlockedOnChildWaitSubagent = {
      id: taskId,
      threadId: parentThreadId,
      origin: "app_owned",
      runId: parentRunId,
      childThreadId,
      status: "pending",
    };
    expect(blocked({ turnItems: delegateWait, subagents: [noWakeMode] })).toBe(false);
    expect(blocked({ turnItems: delegateWait, delegatedTaskId: undefined })).toBe(false);
    expect(blocked({ turnItems: delegateWait, delegatedTaskId: otherTaskId })).toBe(false);
    expect(
      blocked({
        turnItems: turnItems([
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "delegate_task",
            input: { mode: "async" },
          },
        ]),
      }),
    ).toBe(false);
  });

  it("has no proof when a t3_thread_wait names no thread", () => {
    expect(
      blocked({
        turnItems: turnItems([
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: { timeoutMs: 60_000 },
          },
        ]),
      }),
    ).toBe(false);
  });
});

describe("deriveBlockedOnThreadWait (unchanged for its other callers)", () => {
  const parentRunId = RunId.make("run:parent");

  it("still treats any other running execution item as not blocked", () => {
    expect(
      deriveBlockedOnThreadWait({
        activeRun: { id: parentRunId, status: "running" },
        turnItems: [
          { type: "command_execution", status: "running", runId: parentRunId },
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "t3_thread_wait",
            input: {},
          },
        ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
      }),
    ).toBe(false);
  });

  it("still reports a lone running wait as blocked", () => {
    expect(
      deriveBlockedOnThreadWait({
        activeRun: { id: parentRunId, status: "running" },
        turnItems: [
          {
            type: "dynamic_tool",
            status: "running",
            runId: parentRunId,
            toolName: "delegate_task",
            input: { mode: "wait" },
          },
        ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
      }),
    ).toBe(true);
  });
});
