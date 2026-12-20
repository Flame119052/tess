import {
  canonicalJsonDigest,
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2RemoteTaskChild,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  blockingQuestionIdsCursorOf,
  deliveredPendingIdsAfterSync,
  pendingRequestIdsCursorOf,
  pendingRequestsCursorOf,
  pendingRequestsMatchCursor,
  pendingRequestsNeedParentRead,
  pendingRequestsOf,
  pendingRequestsOfSnapshot,
  primaryPendingRequest,
  recoverFollowQuestionState,
  remoteChildWithoutPendingRequests,
  validQuestionCursor,
  wakeablePendingQuestions,
} from "./remotePending.ts";

const createdAt = DateTime.makeUnsafe("2026-12-20T10:00:00.000Z");
const later = DateTime.makeUnsafe("2026-12-20T10:01:00.000Z");
const request = (
  id: string,
  kind: OrchestrationV2PendingRuntimeRequestSummary["kind"] = "user_input",
  overrides: Partial<OrchestrationV2PendingRuntimeRequestSummary> = {},
): OrchestrationV2PendingRuntimeRequestSummary => ({
  id: RuntimeRequestId.make(id),
  kind,
  createdAt,
  blocking: true,
  runId: RunId.make("run:child"),
  ...overrides,
});

const question = request("request:a-question");
const newerQuestion = request("request:b-newer", "user_input", { createdAt: later });
const approval = request("request:c-approval", "command");

describe("remote pending requests", () => {
  it("keeps the metadata cursor stable and distinct from legacy ID digests", () => {
    const cursor = pendingRequestsCursorOf([newerQuestion, question, approval]);
    expect(cursor).toBe(pendingRequestsCursorOf([approval, question, newerQuestion]));
    expect(cursor).not.toBe(pendingRequestIdsCursorOf([question, newerQuestion, approval]));
    expect(pendingRequestsCursorOf([])).not.toBe(canonicalJsonDigest([]));
    expect(pendingRequestsCursorOf([])).not.toBe(blockingQuestionIdsCursorOf([approval]));
    expect(pendingRequestsCursorOf([])).not.toBe(blockingQuestionIdsCursorOf([]));
  });

  it("changes the cursor when metadata changes for the same IDs", () => {
    const base = pendingRequestsCursorOf([question]);
    expect(pendingRequestsCursorOf([{ ...question, createdAt: later }])).not.toBe(base);
    expect(pendingRequestsCursorOf([{ ...question, blocking: false }])).not.toBe(base);
    expect(pendingRequestsCursorOf([{ ...question, userOnly: true }])).not.toBe(base);
    expect(pendingRequestsCursorOf([{ ...question, runId: RunId.make("run:other") }])).not.toBe(
      base,
    );
    expect(pendingRequestsCursorOf([{ ...question, kind: "command" }])).not.toBe(base);
  });

  it("accepts the metadata cursor and both legacy cursor shapes only", () => {
    const requests = [
      question,
      request("request:b-message", "user_input", { blocking: false }),
      approval,
    ];
    expect(pendingRequestsMatchCursor(requests, pendingRequestsCursorOf(requests))).toBe(true);
    expect(pendingRequestsMatchCursor(requests, pendingRequestIdsCursorOf(requests))).toBe(true);
    expect(pendingRequestsMatchCursor(requests, blockingQuestionIdsCursorOf(requests))).toBe(true);
    expect(pendingRequestsMatchCursor(requests, canonicalJsonDigest([question.id]))).toBe(true);
    expect(pendingRequestsMatchCursor(requests, pendingRequestsCursorOf([question]))).toBe(false);
    expect(pendingRequestsMatchCursor(requests, canonicalJsonDigest([approval.id]))).toBe(false);
  });

  it("validates bounded hex cursors", () => {
    expect(validQuestionCursor("0123456789abcdef")).toBe("0123456789abcdef");
    expect(validQuestionCursor("0123456789ABCDEF")).toBeUndefined();
    expect(validQuestionCursor("short")).toBeUndefined();
    expect(validQuestionCursor("x".repeat(10_000))).toBeUndefined();
    expect(validQuestionCursor(undefined)).toBeUndefined();
    expect(validQuestionCursor(["0123456789abcdef"])).toBeUndefined();
  });

  it("reads the full list, falls back to the primary field, and strips both safely", () => {
    const visible = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      label: "Box",
    };
    expect(pendingRequestsOf({ pendingRuntimeRequest: question })).toEqual([question]);
    expect(
      pendingRequestsOf({
        pendingRuntimeRequest: question,
        pendingRuntimeRequests: [question, approval],
      }),
    ).toEqual([question, approval]);
    expect(pendingRequestsOf(undefined)).toEqual([]);
    const remote = {
      ...visible,
      pendingRuntimeRequest: question,
      pendingRuntimeRequests: [question, approval],
    } satisfies OrchestrationV2RemoteTaskChild;
    expect(remoteChildWithoutPendingRequests(remote)).toEqual(visible);
    expect(primaryPendingRequest([question, approval])?.id).toBe(approval.id);
    expect(primaryPendingRequest([newerQuestion, question])?.id).toBe(newerQuestion.id);
  });

  it("defers only blocking questions while a settled-only parent is active, without marking them delivered", () => {
    const deferred = [approval, question];
    const delivered = new Set<RuntimeRequestId>();
    expect(pendingRequestsNeedParentRead(deferred, delivered, "settled_only", false, true)).toBe(
      true,
    );
    const wakeable = wakeablePendingQuestions(deferred, delivered, "settled_only", true, false);
    expect(wakeable).toEqual([]);
    const marked = deliveredPendingIdsAfterSync(
      deferred,
      delivered,
      new Set(wakeable.map((entry) => entry.id)),
      false,
      new Set(),
    );
    expect([...marked]).toEqual([approval.id]);
    expect(marked.has(question.id)).toBe(false);
    // The next settlement read still knows q1 is eligible, even with an approval primary.
    expect(pendingRequestsNeedParentRead(deferred, marked, "settled_only", false, true)).toBe(true);
    expect(wakeablePendingQuestions(deferred, marked, "settled_only", false, false)).toEqual([
      question,
    ]);
  });

  it("wakes both questions regardless of order once the parent settles, and never wakes stale or resolved ones", () => {
    const delivered = new Set<RuntimeRequestId>();
    for (const requests of [
      [question, newerQuestion],
      [newerQuestion, question],
    ]) {
      expect(wakeablePendingQuestions(requests, delivered, "settled_only", false, false)).toEqual(
        requests,
      );
      expect(wakeablePendingQuestions(requests, delivered, "settled_only", false, true)).toEqual(
        [],
      );
    }
    expect(
      wakeablePendingQuestions(
        [question, approval],
        new Set([question.id]),
        "settled_only",
        false,
        false,
      ),
    ).toEqual([]);
    expect(
      wakeablePendingQuestions(
        [{ ...question, userOnly: true }],
        delivered,
        "settled_only",
        false,
        false,
      ),
    ).toEqual([]);
  });

  it("marks previously delivered questions without re-sending, and wakes non-blocking message questions immediately", () => {
    const message = request("request:message", "user_input", { blocking: false });
    expect(wakeablePendingQuestions([message], new Set(), "settled_only", true, false)).toEqual([
      message,
    ]);
    const existing = deliveredPendingIdsAfterSync(
      [question, approval],
      new Set(),
      new Set([question.id]),
      false,
      new Set([question.id]),
    );
    expect([...existing].toSorted()).toEqual([approval.id, question.id].toSorted());
  });
});

describe("restart and older peer recovery", () => {
  it("preserves createdAt for an unchanged id from a legacy question-id snapshot", () => {
    const existing = new Map([[question.id, { ...question, createdAt: later }]]);
    const snapshot = pendingRequestsOfSnapshot(
      { kind: "questionIds", questionIds: [question.id, newerQuestion.id] },
      existing,
      createdAt,
    );
    expect(snapshot[0]).toEqual({ ...question, createdAt: later });
    expect(snapshot[1]).toEqual({
      id: newerQuestion.id,
      kind: "user_input",
      createdAt,
      blocking: true,
    });
    const first = pendingRequestsCursorOf(snapshot);
    const repeated = pendingRequestsOfSnapshot(
      { kind: "questionIds", questionIds: [question.id, newerQuestion.id] },
      new Map(snapshot.map((entry) => [entry.id, entry])),
      later,
    );
    expect(repeated).toEqual(snapshot);
    expect(pendingRequestsCursorOf(repeated)).toBe(first);
  });

  it("recovers queued wakes, previously delivered questions, and pending approvals across restart", () => {
    const visible = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      label: "Box",
    };
    const prefix = "message:remote-question:parent:env:thread:task:";
    const pending = request("request:pending-question");
    const delivered = request("request:delivered-question");
    const previouslyDelivered = request("request:previously-delivered-question");
    const state = recoverFollowQuestionState({
      remote: {
        ...visible,
        pendingRuntimeRequest: approval,
        pendingRuntimeRequests: [approval, pending, delivered, previouslyDelivered],
      },
      queuedMessageIds: [`${prefix}${delivered.id}`, "message:other", prefix],
      messagePrefix: prefix,
      fallbackCreatedAt: createdAt,
    });
    expect(state.pending.get(approval.id)).toEqual(approval);
    expect(state.delivered.has(approval.id)).toBe(false);
    expect(state.delivered.has(pending.id)).toBe(false);
    expect(state.delivered.has(delivered.id)).toBe(true);
    expect(
      pendingRequestsNeedParentRead(
        [...state.pending.values()],
        state.delivered,
        "settled_only",
        false,
        true,
      ),
    ).toBe(true);
    const wakeable = wakeablePendingQuestions(
      [...state.pending.values()],
      state.delivered,
      "settled_only",
      false,
      false,
    );
    expect(wakeable.map((entry) => entry.id)).toEqual(
      [pending.id, previouslyDelivered.id].toSorted(),
    );
    // Once the parent has a wake message from before restart, it is not sent again.
    const previous = deliveredPendingIdsAfterSync(
      [...state.pending.values()],
      state.delivered,
      new Set(wakeable.map((entry) => entry.id)),
      false,
      new Set([previouslyDelivered.id]),
    );
    expect(previous.has(previouslyDelivered.id)).toBe(true);
    expect(previous.has(pending.id)).toBe(false);
    expect(previous.has(approval.id)).toBe(true);
    expect(state.delivered.has(delivered.id)).toBe(true);
  });

  it("recovers a synthetic queued question when the stored summary is missing", () => {
    const state = recoverFollowQuestionState({
      remote: {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        label: "Box",
      },
      queuedMessageIds: ["message:remote-question:parent:env:thread:task:request:queued"],
      messagePrefix: "message:remote-question:parent:env:thread:task:",
      fallbackCreatedAt: later,
    });
    expect(state.pending.get(RuntimeRequestId.make("request:queued"))).toEqual({
      id: RuntimeRequestId.make("request:queued"),
      kind: "user_input",
      createdAt: later,
      blocking: true,
    });
    expect(state.delivered.has(RuntimeRequestId.make("request:queued"))).toBe(true);
  });
});
