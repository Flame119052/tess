import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
} from "./orchestrationV2Projection.ts";
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  createEnvironmentThreadDetailAtoms,
  deriveWorkspaceMutationId,
  sameThreadStructure,
} from "./threadDetail.ts";
import { mergeOlderHistoryIntoProjection } from "./threadHistoryMerge.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");

const assistant: OrchestrationV2TurnItem = {
  id: TurnItemId.make("item-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "assistant_message",
  messageId: MessageId.make("message-assistant"),
  text: "Hel",
  streaming: true,
};

const assistantMessage: OrchestrationV2ConversationMessage = {
  createdBy: "agent",
  creationSource: "provider",
  id: MessageId.make("message-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  role: "assistant",
  text: "Hel",
  attachments: [],
  streaming: true,
  createdAt: v2Now,
  updatedAt: v2Now,
};

function withItem(
  item: OrchestrationV2TurnItem,
  updatedAt = v2Now,
  message: OrchestrationV2ConversationMessage = assistantMessage,
) {
  return {
    ...v2Projection,
    messages: [message],
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      },
    ],
    updatedAt,
  };
}

function withOpens(
  projection: OrchestrationV2ThreadProjection,
  opens: NonNullable<OrchestrationV2ThreadProjection["thread"]["opens"]>,
): OrchestrationV2ThreadProjection {
  return { ...projection, thread: { ...projection.thread, opens } };
}

describe("sameThreadStructure", () => {
  const before = withItem(assistant);

  it("sees a new item", () => {
    const next = { ...before, turnItems: [assistant, { ...assistant, id: TurnItemId.make("b") }] };
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("holds through a recorded open", () => {
    const opened = withOpens(before, { openedAt: 1_000, score: 1, picks: [] });
    const reopened = withOpens(before, {
      openedAt: 2_000,
      scoredAt: 2_000,
      score: 1.9,
      picks: [{ query: "bench", at: 2_000 }],
    });
    expect(sameThreadStructure(opened, reopened)).toBe(true);
    // The server answers an open with its visit mark in the same update.
    const thread = { ...reopened.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(opened, { ...reopened, thread })).toBe(true);
  });

  it("sees other thread changes", () => {
    const thread = { ...before.thread, title: "Renamed" };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(false);
  });

  it("sees changes outside the turn items", () => {
    expect(sameThreadStructure(before, { ...before, runs: [] })).toBe(false);
  });
});

describe("lastVisitedAtAtom", () => {
  it("follows a visit mark the quiet thread holds through", () => {
    const projection = withItem(assistant);
    const state = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => state);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
    const registry = AtomRegistry.make();
    const unmountQuiet = registry.mount(details.quietThreadAtom(ref));
    const unmountVisit = registry.mount(details.lastVisitedAtAtom(ref));
    const quietBefore = registry.get(details.quietThreadAtom(ref));

    const visited = { ...projection, thread: { ...projection.thread, lastVisitedAt: later } };
    registry.set(
      state,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(visited) }),
    );

    expect(registry.get(details.quietThreadAtom(ref))).toBe(quietBefore);
    expect(registry.get(details.lastVisitedAtAtom(ref))).toBe(later);
    unmountQuiet();
    unmountVisit();
    registry.dispose();
  });
});

describe("quietThreadAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  function setup(initial: OrchestrationV2ThreadProjection) {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const quietAtom = createEnvironmentThreadDetailAtoms(() => stateAtom).quietThreadAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    return {
      read: () => registry.get(quietAtom),
      [Symbol.dispose]: () => registry.dispose(),
      push: (projection: OrchestrationV2ThreadProjection | null) =>
        registry.set(
          stateAtom,
          AsyncResult.success({
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            data: Option.fromNullishOr(projection),
          }),
        ),
    };
  }

  it("keeps the same value through streamed text", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello there", updatedAt: later }, later));
    expect(thread.read()).toBe(first);
  });

  it("passes a structure change on", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello", status: "completed", streaming: false }));
    const next = thread.read();
    expect(next).not.toBe(first);
    expect(next?.projection.turnItems[0]).toMatchObject({ status: "completed", streaming: false });
  });
});

describe("timelineVisibleTurnItemsAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  it("holds through streamed assistant text while the message reads its own text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: " " })),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    registry.mount(textAtom);
    const push = (item: OrchestrationV2TurnItem) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem(item, later)),
        }),
      );
    const blank = registry.get(timelineAtom);
    push({ ...assistant, text: "Hel", updatedAt: later });
    const first = registry.get(timelineAtom);
    expect(first).not.toBe(blank);
    expect(first[0]?.item).toMatchObject({ text: "Hel", streaming: true });

    push({ ...assistant, text: "Hello", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(first);
    expect(registry.get(textAtom)).toBe("Hello");

    push({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "Hello", streaming: false });
    registry.dispose();
  });

  it("follows a streaming reply's first visible text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: "" })),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    const push = (text: string) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem({ ...assistant, text, updatedAt: later }, later)),
        }),
      );
    const blank = registry.get(timelineAtom);

    push("\n");
    expect(registry.get(timelineAtom)).toBe(blank);

    push("\nHi");
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "\nHi" });
    registry.dispose();
  });

  it("holds quiet and timeline atoms steady across text-delta chunks until done", () => {
    const initial = withItem(assistant);
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(initial),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const quietAtom = details.quietThreadAtom(ref);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    registry.mount(timelineAtom);
    registry.mount(textAtom);

    const firstQuiet = registry.get(quietAtom);
    const firstTimeline = registry.get(timelineAtom);
    const mid = applyOrchestrationV2ThreadTextDelta(initial, {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 3,
      chunk: "lo world",
      occurredAt: later,
    });
    expect(mid).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(mid!) }),
    );
    expect(registry.get(quietAtom)).toBe(firstQuiet);
    expect(registry.get(timelineAtom)).toBe(firstTimeline);
    expect(registry.get(textAtom)).toBe("Hello world");

    const done = applyOrchestrationV2ThreadTextDelta(mid, {
      kind: "text-delta",
      sequence: 3,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 11,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
    expect(done).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(done!) }),
    );
    expect(registry.get(quietAtom)).not.toBe(firstQuiet);
    expect(registry.get(timelineAtom)).not.toBe(firstTimeline);
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({
      text: "Hello world!",
      streaming: false,
      status: "completed",
    });
    registry.dispose();
  });
});

it("only compares replaced entries in a streamed reducer delta", () => {
  const size = 100;
  let slotReads = 0;
  const countReads = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) slotReads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const items = Array.from({ length: size }, (_, index) => ({
    ...assistant,
    id: TurnItemId.make(`item-${index}`),
    ordinal: index,
  }));
  const before = {
    ...v2Projection,
    turnItems: countReads(items),
    visibleTurnItems: countReads(
      items.map((item, position) => ({
        item,
        position,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
      })),
    ),
  };
  const next = applyOrchestrationV2ProjectionEvent(before, {
    id: EventId.make("text-delta"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...items.at(-1)!, text: "Hello", updatedAt: later },
  });
  slotReads = 0;

  expect(sameThreadStructure(before, next!)).toBe(true);
  expect(slotReads).toBeLessThanOrEqual(2);
});

describe("derived thread state through a streamed message", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const runId = RunId.make("run-1");
  const streamed: OrchestrationV2ConversationMessage = {
    id: MessageId.make("message-assistant"),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "Hel",
    attachments: [],
    streaming: true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const queuedMessage: OrchestrationV2ConversationMessage = {
    ...streamed,
    id: MessageId.make("message-queued"),
    runId: RunId.make("run-2"),
    role: "user",
    text: "Then run the tests",
    streaming: false,
    createdBy: "user",
    creationSource: "mobile",
  };
  const queuedRun: OrchestrationV2Run = {
    id: RunId.make("run-2"),
    threadId: v2ThreadId,
    ordinal: 2,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: queuedMessage.id,
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued",
    requestedAt: v2Now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const checkpoint = (ordinal: number): OrchestrationV2Checkpoint => ({
    id: CheckpointId.make(`checkpoint-${ordinal}`),
    threadId: v2ThreadId,
    scopeId: CheckpointScopeId.make("scope"),
    runId,
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: ordinal,
    ref: CheckpointRef.make(`refs/t3/checkpoint-${ordinal}`),
    status: "ready",
    files: [],
    capturedAt: v2Now,
  });
  const initial: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [queuedRun],
    messages: [streamed, queuedMessage],
    checkpoints: [checkpoint(1)],
  };

  function setup() {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const queue = details.queueWorkflowAtom(ref);
    const checkpoints = details.checkpointSummariesAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(queue);
    registry.mount(checkpoints);
    let projection = initial;
    return {
      queue: () => registry.get(queue),
      checkpoints: () => registry.get(checkpoints),
      apply: (event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1]) => {
        projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
        registry.set(
          stateAtom,
          AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
        );
      },
      [Symbol.dispose]: () => registry.dispose(),
    };
  }

  const messageUpdated = (message: OrchestrationV2ConversationMessage) => ({
    id: EventId.make(`event-${message.id}-${message.text.length}`),
    type: "message.updated" as const,
    threadId: v2ThreadId,
    occurredAt: later,
    payload: message,
  });

  it("keeps the queue workflow through streamed text and follows a queued message edit", () => {
    using thread = setup();
    const first = thread.queue();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.queue()).toBe(first);

    thread.apply(messageUpdated({ ...queuedMessage, text: "Then run lint", updatedAt: later }));
    expect(thread.queue()?.queuedRuns.map((queued) => queued.text)).toEqual(["Then run lint"]);
  });

  it("keeps checkpoint summaries through streamed text and follows new assistant messages and checkpoints", () => {
    using thread = setup();
    const first = thread.checkpoints();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.checkpoints()).toBe(first);

    const followUp = { ...streamed, id: MessageId.make("message-follow-up"), text: "Done" };
    thread.apply(messageUpdated(followUp));
    expect(thread.checkpoints().map((summary) => summary.assistantMessageId)).toEqual([
      followUp.id,
    ]);

    thread.apply({
      id: EventId.make("checkpoint-2"),
      type: "checkpoint.captured",
      threadId: v2ThreadId,
      occurredAt: later,
      payload: checkpoint(2),
    });
    expect(thread.checkpoints().map((summary) => summary.checkpointTurnCount)).toEqual([1, 2]);
  });
});

it("blocks promoting a queued message when only the Stop marker arrives", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const running = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: "provider-thread" },
    runs: [
      { id: "active", ordinal: 1, status: "running", userMessageId: "first", activeAttemptId: "a" },
      { id: "queued", ordinal: 2, status: "queued", userMessageId: "second" },
    ],
    providerThreads: [{ id: "provider-thread", providerSessionId: "session" }],
    providerSessions: [
      {
        id: "session",
        status: "running",
        capabilities: { turns: { supportsActiveSteering: true } },
      },
    ],
    providerTurns: [{ runAttemptId: "a", status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
  const state = (projection: OrchestrationV2ThreadProjection) =>
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
  const stateAtom = Atom.make(state(running));
  const queue = createEnvironmentThreadDetailAtoms(() => stateAtom).queueWorkflowAtom(ref);
  const registry = AtomRegistry.make();
  registry.mount(queue);
  expect(registry.get(queue)?.queuedRuns[0]?.stopBlocksPromotion).toBe(false);

  const stop = {
    runId: "active",
    type: "run_interrupt_request",
  } as unknown as OrchestrationV2TurnItem;
  registry.set(stateAtom, state({ ...running, turnItems: [stop] }));
  expect(registry.get(queue)?.queuedRuns[0]?.stopBlocksPromotion).toBe(true);
  registry.dispose();
});

function replaceItem(projection: OrchestrationV2ThreadProjection, item: OrchestrationV2TurnItem) {
  return applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make(`event-${item.id}`),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: item.updatedAt,
    payload: item,
  })!;
}

it("matches full structure comparisons across streamed, batched, and reordered updates", () => {
  const message = { ...assistant, ordinal: 2 };
  const reasoning = {
    ...assistant,
    id: TurnItemId.make("reasoning"),
    type: "reasoning" as const,
    ordinal: 1,
  };
  const initial = mergeOlderHistoryIntoProjection(withItem(message), [
    withItem(reasoning).visibleTurnItems[0]!,
  ]);
  const updates = [
    { ...message, text: "Hello", updatedAt: later },
    { ...reasoning, text: "Thinking", updatedAt: later },
    { ...reasoning, text: "Done", status: "completed" as const, streaming: false },
    { ...message, text: "Hello there", updatedAt: later },
    { ...message, text: "Hello there", ordinal: 0 },
    { ...message, text: "More text", ordinal: 0 },
    { ...message, text: "More text", ordinal: 2 },
    { ...message, text: "More text", runId: RunId.make("another-run") },
  ];
  const projections = [initial];
  const withoutHints = (projection: OrchestrationV2ThreadProjection) => ({
    ...projection,
    turnItems: projection.turnItems.slice(),
    visibleTurnItems: projection.visibleTurnItems.slice(),
  });
  const consecutive: boolean[] = [];
  for (const item of updates) {
    const previous = projections.at(-1)!;
    const next = replaceItem(previous, item);
    consecutive.push(sameThreadStructure(previous, next));
    // All earlier snapshots include readers that skip one or several updates in a batch.
    for (const before of projections) {
      expect(sameThreadStructure(before, next)).toBe(
        sameThreadStructure(withoutHints(before), withoutHints(next)),
      );
    }
    projections.push(next);
  }

  // A resumed snapshot can reuse item ids while changing a different row.
  const snapshot = withoutHints(projections[1]!);
  const resumed = replaceItem(snapshot, { ...reasoning, title: "Restored reasoning" });
  const sibling = replaceItem(initial, { ...message, text: "Another stream" });
  const reconnected = replaceItem(resumed, { ...message, text: "Resumed stream" });
  for (const before of [initial, sibling, projections[1]!, resumed]) {
    expect(sameThreadStructure(before, reconnected)).toBe(
      sameThreadStructure(withoutHints(before), withoutHints(reconnected)),
    );
  }
  expect(sameThreadStructure(sibling, reconnected)).toBe(false);
  expect(sameThreadStructure(resumed, reconnected)).toBe(true);

  expect(consecutive).toEqual([true, true, false, true, false, true, false, false]);
  expect(sameThreadStructure(initial, projections[4]!)).toBe(false);
  expect(projections[5]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [assistant.id, 0],
    [reasoning.id, 1],
  ]);
  expect(projections[7]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [reasoning.id, 0],
    [assistant.id, 1],
  ]);
});

describe("assistantMessageTextAtom targeted streaming dispatch", () => {
  const ref = { environmentId: EnvironmentId.make("environment-text-hub"), threadId: v2ThreadId };
  const itemFor = (id: string, ordinal: number, text: string): OrchestrationV2TurnItem => ({
    ...assistant,
    id: TurnItemId.make(id),
    messageId: MessageId.make(`message-${id}`),
    ordinal,
    text,
  });
  const messageFor = (item: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>) => ({
    ...assistantMessage,
    id: item.messageId,
    text: item.text,
  });
  const rowFor = (item: OrchestrationV2TurnItem, position: number) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: v2ThreadId,
    sourceItemId: item.id,
    item,
  });
  const deltaFor = (
    projection: OrchestrationV2ThreadProjection,
    itemId: TurnItemId,
    chunk: string,
    sequence: number,
  ) => {
    const item = projection.turnItems.find(
      (candidate): candidate is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
        candidate.id === itemId && candidate.type === "assistant_message",
    );
    expect(item).toBeDefined();
    return {
      kind: "text-delta" as const,
      sequence,
      target: "message" as const,
      id: item!.messageId,
      mirrorItemId: item!.id,
      offset: item!.text.length,
      chunk,
      occurredAt: later,
    };
  };

  it("wakes only the replaced row's subscribed atom and rereads cold atoms accurately", () => {
    const active = itemFor("active-assistant", 1, "Hel") as Extract<
      OrchestrationV2TurnItem,
      { type: "assistant_message" }
    >;
    const sibling = itemFor("sibling-assistant", 2, "Sibling") as Extract<
      OrchestrationV2TurnItem,
      { type: "assistant_message" }
    >;
    const cold = itemFor("cold-assistant", 3, "Cold") as Extract<
      OrchestrationV2TurnItem,
      { type: "assistant_message" }
    >;
    const initial: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      messages: [active, sibling, cold].map(messageFor),
      turnItems: [active, sibling, cold],
      visibleTurnItems: [rowFor(active, 0), rowFor(sibling, 1), rowFor(cold, 2)],
    };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    const activeAtom = details.assistantMessageTextAtom(ref, active.id);
    const siblingAtom = details.assistantMessageTextAtom(ref, sibling.id);
    const coldAtom = details.assistantMessageTextAtom(ref, cold.id);
    const unmountActive = registry.mount(activeAtom);
    const unmountSibling = registry.mount(siblingAtom);
    expect(registry.get(activeAtom)).toBe("Hel");
    expect(registry.get(siblingAtom)).toBe("Sibling");
    expect(registry.get(coldAtom)).toBe("Cold");

    const counts = { active: 0, sibling: 0 };
    const unsubscribers = [
      registry.subscribe(activeAtom, () => {
        counts.active += 1;
      }),
      registry.subscribe(siblingAtom, () => {
        counts.sibling += 1;
      }),
    ];

    let current = initial;
    const activeNext = applyOrchestrationV2ThreadTextDelta(
      current,
      deltaFor(current, active.id, "lo", 2),
    );
    expect(activeNext).not.toBeNull();
    expect(sameThreadStructure(current, activeNext!)).toBe(true);
    current = activeNext!;
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(current) }),
    );
    expect(counts).toEqual({ active: 1, sibling: 0 });
    expect(registry.get(activeAtom)).toBe("Hello");
    expect(registry.get(siblingAtom)).toBe("Sibling");
    expect(registry.get(coldAtom)).toBe("Cold");

    const coldNext = applyOrchestrationV2ThreadTextDelta(
      current,
      deltaFor(current, cold.id, "er", 3),
    );
    expect(coldNext).not.toBeNull();
    current = coldNext!;
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(current) }),
    );
    expect(counts).toEqual({ active: 1, sibling: 0 });
    expect(registry.get(coldAtom)).toBe("Colder");

    for (const unsubscribe of unsubscribers) unsubscribe();
    unmountActive();
    unmountSibling();
    registry.dispose();
  });

  it("keeps targeted text updates working through resolved question history rows", () => {
    const requestId = RuntimeRequestId.make("resolved-question");
    const question: OrchestrationV2TurnItem = {
      id: TurnItemId.make("question-item"),
      threadId: v2ThreadId,
      runId: null,
      nodeId: NodeId.make("question-node"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      type: "user_input_request",
      requestId,
      responseMode: "message",
      questions: [
        {
          id: "next",
          header: "Next",
          question: "What should happen next?",
          required: true,
          allowCustomAnswer: false,
          options: [{ label: "Continue", value: "continue", description: "Resume work" }],
        },
      ],
    };
    const active = itemFor("question-stream-assistant", 1, "Hel") as Extract<
      OrchestrationV2TurnItem,
      { type: "assistant_message" }
    >;
    const initial: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runtimeRequests: [
        {
          id: requestId,
          nodeId: NodeId.make("question-node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "resolved",
          responseCapability: { type: "message" },
          createdAt: v2Now,
          resolvedAt: v2Now,
          answers: { next: "continue" },
        },
      ],
      messages: [messageFor(active)],
      turnItems: [question, active],
      visibleTurnItems: [rowFor(question, 0), rowFor(active, 1)],
    };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, active.id);
    const unmountTimeline = registry.mount(timelineAtom);
    const unmountText = registry.mount(textAtom);
    const firstTimeline = registry.get(timelineAtom);
    let timelineNotifications = 0;
    const unsubscribeTimeline = registry.subscribe(timelineAtom, () => {
      timelineNotifications += 1;
    });

    const next = applyOrchestrationV2ThreadTextDelta(
      initial,
      deltaFor(initial, active.id, "lo", 2),
    );
    expect(next).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(next!) }),
    );

    expect(registry.get(textAtom)).toBe("Hello");
    expect(registry.get(timelineAtom)).toBe(firstTimeline);
    expect(timelineNotifications).toBe(0);
    unsubscribeTimeline();
    unmountTimeline();
    unmountText();
    registry.dispose();
  });
});

describe("deriveWorkspaceMutationId", () => {
  const item = (id: string, type: string, status: string) =>
    ({
      item: { id: TurnItemId.make(id), type, status },
    }) as unknown as ThreadStructureVisibleTurnItem;

  it("keys on the latest finished command or file change and the latest checkpoint", () => {
    expect(
      deriveWorkspaceMutationId(
        [
          item("edit", "file_change", "completed"),
          item("reply", "assistant_message", "completed"),
          item("command", "command_execution", "running"),
        ],
        "2026-01-01T00:00:00.000Z",
      ),
    ).toBe(JSON.stringify(["edit", "2026-01-01T00:00:00.000Z"]));
    expect(
      deriveWorkspaceMutationId(
        [item("edit", "file_change", "completed"), item("mcp", "dynamic_tool", "completed")],
        null,
      ),
    ).toBe(JSON.stringify(["mcp", null]));
  });

  it("changes when an earlier background tool finishes after a later one", () => {
    const running = [
      item("background-write", "command_execution", "running"),
      item("check", "command_execution", "completed"),
    ];
    const finished = [item("background-write", "command_execution", "completed"), running[1]!];
    expect(deriveWorkspaceMutationId(finished, null)).not.toBe(
      deriveWorkspaceMutationId(running, null),
    );
  });
});

it("keeps derived thread atoms quiet across streamed assistant text deltas", () => {
  const ref = { environmentId: EnvironmentId.make("env-bench"), threadId: v2ThreadId };
  const initial = withItem({ ...assistant, text: "Hel" });
  const stateAtom = Atom.make(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some<OrchestrationV2ThreadProjection>(initial),
    }),
  );
  const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();

  const quietAtom = details.quietThreadAtom(ref);
  const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
  const queueAtom = details.queueWorkflowAtom(ref);
  const stopAtom = details.runStopAtom(ref);
  const queuedAtom = details.queuedCountAtom(ref);
  const checkpointsAtom = details.checkpointSummariesAtom(ref);
  const pendingRequestsAtom = details.pendingRequestsAtom(ref);
  const activeTextAtom = details.assistantMessageTextAtom(ref, assistant.id);

  // Prime each atom before subscribing so only post-mount notifications are counted.
  registry.get(quietAtom);
  registry.get(timelineAtom);
  registry.get(queueAtom);
  registry.get(stopAtom);
  registry.get(queuedAtom);
  registry.get(checkpointsAtom);
  registry.get(pendingRequestsAtom);
  registry.get(activeTextAtom);

  const counts = {
    quiet: 0,
    timeline: 0,
    queue: 0,
    stop: 0,
    queued: 0,
    checkpoints: 0,
    pendingRequests: 0,
    activeText: 0,
  };
  const unsub = [
    registry.subscribe(quietAtom, () => {
      counts.quiet += 1;
    }),
    registry.subscribe(timelineAtom, () => {
      counts.timeline += 1;
    }),
    registry.subscribe(queueAtom, () => {
      counts.queue += 1;
    }),
    registry.subscribe(stopAtom, () => {
      counts.stop += 1;
    }),
    registry.subscribe(queuedAtom, () => {
      counts.queued += 1;
    }),
    registry.subscribe(checkpointsAtom, () => {
      counts.checkpoints += 1;
    }),
    registry.subscribe(pendingRequestsAtom, () => {
      counts.pendingRequests += 1;
    }),
    registry.subscribe(activeTextAtom, () => {
      counts.activeText += 1;
    }),
  ];

  let current: OrchestrationV2ThreadProjection = initial;
  let offset = 3;
  for (let i = 1; i <= 20; i += 1) {
    const chunk = `chunk-${i} `;
    const next = applyOrchestrationV2ThreadTextDelta(current, {
      kind: "text-delta",
      sequence: i + 1,
      occurredAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(i).padStart(2, "0")}.000Z`),
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset,
      chunk,
    });
    expect(next).not.toBeNull();
    current = next!;
    offset += chunk.length;
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(current),
      }),
    );
  }

  for (const stop of unsub) stop();
  expect(counts).toEqual({
    quiet: 0,
    timeline: 0,
    queue: 0,
    stop: 0,
    queued: 0,
    checkpoints: 0,
    pendingRequests: 0,
    activeText: 20,
  });
  expect(registry.get(activeTextAtom)).toContain("chunk-20");
  registry.dispose();
});
