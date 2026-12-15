import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";

it.effect("recovery closes a secret card but leaves a link card and an unread steer open", () => {
  const threadId = ThreadId.make("thread_secret_recovery");
  const runId = RunId.make("run_secret_recovery");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [
      { runAttemptId: RunAttemptId.make("attempt_secret_recovery"), status: "running" },
    ],
    runs: [
      {
        id: runId,
        status: "running",
        activeAttemptId: RunAttemptId.make("attempt_secret_recovery"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [
      {
        id: "turn-item:secret-request:recovery",
        threadId,
        runId,
        nodeId: null,
        type: "secret_request",
        status: "waiting",
        secretStatus: "pending",
        label: "GitHub token",
        reason: "Used as GH_TOKEN.",
      },
      {
        id: "turn-item:link-request:recovery",
        threadId,
        runId,
        nodeId: null,
        type: "link_request",
        status: "waiting",
        linkStatus: "pending",
        url: "https://box.example.ts.net",
        reason: "Run the suite there.",
      },
      {
        id: "turn-item:steer:recovery",
        threadId,
        runId,
        nodeId: null,
        type: "user_message",
        status: "pending",
        inputIntent: "steer",
        messageId: "message:steer:recovery",
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),

    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          onCancellations: () => () => {},
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    const cards = (committedInput?.events ?? []).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    const secret = cards.find((card) => card.type === "secret_request");
    assert.equal(secret?.status, "cancelled");
    assert.equal(secret?.type === "secret_request" ? secret.secretStatus : null, "cancelled");
    // Nothing in memory waits on a link card; the user can still answer it.
    // Claude never reported reading the steer, so the orchestrator queues it.
    assert.deepEqual(
      cards.filter((card) => card.type === "link_request" || card.type === "user_message"),
      [],
    );
  }).pipe(Effect.provide(layer.pipe(Layer.provide(NodeCrypto.layer))));
});

it.effect(
  "recovery cancels an unaccepted user run instead of requeuing it when stop was requested before restart",
  () => {
    const threadId = ThreadId.make("thread_stopped_unaccepted_recovery");
    const runId = RunId.make("run_stopped_unaccepted_recovery");
    const attemptId = RunAttemptId.make("attempt_stopped_unaccepted_recovery");
    const userMessageId = MessageId.make("message_stopped_unaccepted_recovery");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: {
        id: threadId,
        lineage: { relationshipToParent: "root", parentThreadId: null },
        forkedFrom: null,
      },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runs: [
        {
          id: runId,
          threadId,
          status: "running",
          startedAt: "2026-09-13T00:00:00.000Z",
          completedAt: null,
          activeAttemptId: attemptId,
          rootNodeId: "node_stopped_unaccepted_recovery",
          providerInstanceId: ProviderInstanceId.make("codex"),
          userMessageId,
          queuePosition: null,
          queueHeld: false,
        },
      ],
      attempts: [
        {
          id: attemptId,
          runId,
          rootNodeId: "node_stopped_unaccepted_recovery",
          status: "running",
          startedAt: "2026-09-13T00:00:00.000Z",
          completedAt: null,
        },
      ],
      nodes: [
        {
          id: "node_stopped_unaccepted_recovery",
          runId,
          status: "running",
          startedAt: "2026-09-13T00:00:00.000Z",
          completedAt: null,
        },
      ],
      subagents: [],
      messages: [],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;

    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: () =>
              Effect.succeed(
                new Map([
                  [
                    userMessageId,
                    {
                      id: userMessageId,
                      threadId,
                      createdBy: "user",
                    },
                  ],
                ]) as never,
              ),
            getThreadRecords: (_id, fields, filter) => {
              const requested = new Set<string>(fields);
              return Effect.succeed({
                ...(requested.has("providerTurns") ? { providerTurns: [] } : {}),
                ...(requested.has("turnItems")
                  ? {
                      turnItems: filter?.turnItemTypes?.includes("run_interrupt_request")
                        ? [
                            {
                              id: "turn-item:stop-request",
                              threadId,
                              runId,
                              type: "run_interrupt_request",
                              status: "completed",
                              message: "Stopped by user",
                            },
                          ]
                        : [
                            {
                              id: "turn-item:user-message",
                              threadId,
                              runId,
                              type: "user_message",
                              messageId: userMessageId,
                              inputIntent: "turn",
                              status: "running",
                            },
                          ],
                    }
                  : {}),
              } as never);
            },
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            onCancellations: () => () => {},
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const runUpdates = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "run.updated" && event.payload.id === runId ? [event.payload] : [],
      );
      assert.equal(runUpdates.length, 1);
      assert.equal(runUpdates[0]?.status, "cancelled");
      assert.notEqual(runUpdates[0]?.queueHeld, true);
      const requeuedUserItems = (committedInput?.events ?? []).filter(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "user_message" &&
          event.payload.inputIntent === "queued_turn",
      );
      assert.equal(requeuedUserItems.length, 0);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(NodeCrypto.layer))));
  },
);
