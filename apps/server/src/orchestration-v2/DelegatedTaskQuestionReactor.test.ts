import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";

import { remoteQuestionIds } from "../peer/remoteQuestion.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const now = DateTime.makeUnsafe("2026-12-20T10:00:00.000Z");
const parentThreadId = ThreadId.make("thread:parent");
const parentRunId = RunId.make("run:parent");
const childRunId = RunId.make("run:child");
const taskId = NodeId.make("node:task");
const requestId = RuntimeRequestId.make("request:question");

const remoteTask = (
  pendingRuntimeRequest: OrchestrationV2Subagent["remoteChild"] extends infer R
    ? R extends { pendingRuntimeRequest?: infer P }
      ? P
      : never
    : never,
): OrchestrationV2Subagent =>
  ({
    id: taskId,
    threadId: parentThreadId,
    runId: parentRunId,
    parentNodeId: NodeId.make("node:parent-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "remote",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Check the deployment on the box.",
    title: null,
    model: null,
    completionWake: "settled_only",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    remoteChild: {
      environmentId: EnvironmentId.make("env-box"),
      threadId: ThreadId.make("thread:box-child"),
      label: "Box",
      pendingRuntimeRequest,
    },
  }) as unknown as OrchestrationV2Subagent;

it.effect("wakes a remote task's parent when its settled wait ends, not for approvals", () =>
  Effect.gen(function* () {
    const commands: Array<unknown> = [];
    let task = remoteTask({
      id: requestId,
      kind: "user_input",
      createdAt: now,
      blocking: true,
      runId: childRunId,
    });
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
      Effect.provide(
        DelegatedTaskQuestionReactor.layer.pipe(
          Layer.provide(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              dispatch: (command: unknown) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
            } as never),
          ),
          Layer.provide(
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThreadRecords: () =>
                Effect.succeed({
                  thread: { id: parentThreadId, archivedAt: null, deletedAt: null },
                  subagents: [task],
                  runs: [],
                  runtimeRequests: [],
                }),
            } as never),
          ),
        ),
      ),
    );
    const event = {
      type: "run.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { id: parentRunId, status: "completed" },
    } as never;
    yield* reactor.handle(event);
    const ids = remoteQuestionIds({
      parentThreadId,
      environmentId: "env-box",
      threadId: "thread:box-child",
      taskId,
      requestId,
    });
    expect(commands).toEqual([
      expect.objectContaining({
        type: "message.dispatch",
        threadId: parentThreadId,
        commandId: ids.commandId,
        messageId: ids.messageId,
        notification: expect.objectContaining({
          source: {
            kind: "delegated_task",
            taskIds: [taskId],
            remoteChild: {
              environmentId: "env-box",
              threadId: "thread:box-child",
              label: "Box",
            },
          },
          outcome: "updated",
          sourceRunId: parentRunId,
        }),
      }),
    ]);
    yield* reactor.handle(event);
    expect(commands).toHaveLength(2);
    expect((commands[1] as { commandId?: string }).commandId).toBe(ids.commandId);

    task = remoteTask({
      id: RuntimeRequestId.make("request:approval"),
      kind: "command",
      createdAt: now,
      blocking: true,
      runId: childRunId,
    });
    yield* reactor.handle(event);
    expect(commands).toHaveLength(2);
  }),
);

const summary = (
  id: string,
  kind: OrchestrationV2PendingRuntimeRequestSummary["kind"] = "user_input",
  overrides: Partial<OrchestrationV2PendingRuntimeRequestSummary> = {},
): OrchestrationV2PendingRuntimeRequestSummary => ({
  id: RuntimeRequestId.make(id),
  kind,
  createdAt: now,
  blocking: true,
  runId: childRunId,
  ...overrides,
});

const taskWithPending = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  overrides: Partial<OrchestrationV2Subagent> = {},
) =>
  ({
    ...remoteTask(requests[0]),
    status: "running",
    remoteChild: {
      environmentId: EnvironmentId.make("env-box"),
      threadId: ThreadId.make("thread:box-child"),
      label: "Box",
      ...(requests[0] === undefined ? {} : { pendingRuntimeRequest: requests[0] }),
      ...(requests.length === 0 ? {} : { pendingRuntimeRequests: requests }),
    },
    ...overrides,
  }) as unknown as OrchestrationV2Subagent;

const reactorForTask = (initial: () => OrchestrationV2Subagent) =>
  Effect.gen(function* () {
    const commands: Array<Record<string, unknown>> = [];
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
      Effect.provide(
        DelegatedTaskQuestionReactor.layer.pipe(
          Layer.provide(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              dispatch: (command: Record<string, unknown>) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
            } as never),
          ),
          Layer.provide(
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThreadRecords: (
                _threadId: ThreadId,
                _fields: unknown,
                filter?: {
                  subagentStatuses?: ReadonlyArray<string>;
                  subagentRunIds?: ReadonlyArray<RunId>;
                },
              ) =>
                Effect.succeed({
                  thread: { id: parentThreadId, archivedAt: null, deletedAt: null },
                  subagents: [initial()].filter(
                    (task) =>
                      (filter?.subagentRunIds === undefined ||
                        (task.runId !== null && filter.subagentRunIds.includes(task.runId))) &&
                      (filter?.subagentStatuses === undefined ||
                        filter.subagentStatuses.includes(task.status)),
                  ),
                  runs: [],
                  runtimeRequests: [],
                }),
            } as never),
          ),
        ),
      ),
    );
    return { reactor, commands };
  });

it.effect("settlement catches up every pending linked question without new peer events", () =>
  Effect.gen(function* () {
    const approval = summary("request:a-approval", "command");
    const first = summary("request:b-first", "user_input", { createdAt: DateTime.makeUnsafe(1) });
    const second = summary("request:c-second", "user_input", { createdAt: DateTime.makeUnsafe(2) });
    const userOnly = summary("request:d-user", "user_input", { userOnly: true });
    const nonBlocking = summary("request:e-message", "user_input", { blocking: false });
    const event = {
      type: "run.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { id: parentRunId, status: "completed" },
    } as never;

    for (const requests of [
      [approval, first],
      [first, second],
      [second, first],
    ]) {
      const { reactor, commands } = yield* reactorForTask(() => taskWithPending(requests));
      yield* reactor.handle(event);
      const eligible = requests.filter(
        (request) =>
          request.kind === "user_input" && request.userOnly !== true && request.blocking !== false,
      );
      expect(commands.map((command) => command.type)).toEqual(
        eligible.map(() => "message.dispatch"),
      );
      expect(commands.map((command) => command.messageId)).toEqual(
        eligible.map(
          (request) =>
            remoteQuestionIds({
              parentThreadId,
              environmentId: "env-box",
              threadId: "thread:box-child",
              taskId,
              requestId: request.id,
            }).messageId,
        ),
      );
      for (const [index, command] of commands.entries()) {
        const request = eligible[index]!;
        expect(command.text).toContain(request.id);
        expect(command.text).toContain("is blocked on a question");
        expect(JSON.stringify(command)).not.toContain("secret");
        expect(command.notification).toMatchObject({
          source: {
            kind: "delegated_task",
            taskIds: [taskId],
            remoteChild: {
              environmentId: "env-box",
              threadId: "thread:box-child",
              label: "Box",
            },
          },
          outcome: "updated",
          sourceRunId: parentRunId,
        });
      }
      // A repeated settlement report reuses the deterministic wake ids.
      yield* reactor.handle(event);
      expect(commands).toHaveLength(eligible.length * 2);
      expect(commands.slice(eligible.length).map((command) => command.commandId)).toEqual(
        commands.slice(0, eligible.length).map((command) => command.commandId),
      );
    }

    const { reactor, commands } = yield* reactorForTask(() =>
      taskWithPending([approval, first, userOnly, nonBlocking]),
    );
    yield* reactor.handle(event);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.messageId).toBe(
      remoteQuestionIds({
        parentThreadId,
        environmentId: "env-box",
        threadId: "thread:box-child",
        taskId,
        requestId: first.id,
      }).messageId,
    );
  }),
);

it.effect(
  "settlement does not wake stale questions once the linked task ended or is disposed",
  () =>
    Effect.gen(function* () {
      const question = summary("request:a-question");
      const event = {
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { id: parentRunId, status: "completed" },
      } as never;
      for (const task of [
        taskWithPending([question], { status: "completed" }),
        taskWithPending([question], { status: "cancelled" }),
        taskWithPending([question], {
          completionDelivery: { state: "disposed", observedByRunId: null },
        }),
      ]) {
        const { reactor, commands } = yield* reactorForTask(() => task);
        yield* reactor.handle(event);
        expect(commands).toEqual([]);
      }
    }),
);
