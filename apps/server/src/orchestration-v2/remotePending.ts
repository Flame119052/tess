import {
  canonicalJsonDigest,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2RemoteTaskChild,
  type OrchestratorMcpPendingRequest,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const QUESTION_CURSOR_PATTERN = /^[0-9a-f]{16}$/;

export const validQuestionCursor = (value: unknown): string | undefined =>
  typeof value === "string" && QUESTION_CURSOR_PATTERN.test(value) ? value : undefined;

export const pendingRequestSummary = (
  request: OrchestratorMcpPendingRequest,
): OrchestrationV2PendingRuntimeRequestSummary => ({
  id: request.id,
  kind: request.kind,
  createdAt: DateTime.makeUnsafe(request.createdAt),
  ...(request.blocking === undefined ? {} : { blocking: request.blocking }),
  ...(request.userOnly === undefined ? {} : { userOnly: request.userOnly }),
  ...(request.runId === undefined ? {} : { runId: request.runId }),
});

export type PendingRequestSnapshot =
  | {
      readonly kind: "requests";
      readonly requests: ReadonlyArray<OrchestratorMcpPendingRequest>;
    }
  | {
      readonly kind: "questionIds";
      readonly questionIds: ReadonlyArray<RuntimeRequestId>;
    };

export const pendingRequestsOfSnapshot = (
  snapshot: PendingRequestSnapshot,
  existingById: ReadonlyMap<RuntimeRequestId, OrchestrationV2PendingRuntimeRequestSummary>,
  fallbackCreatedAt: DateTime.Utc,
) =>
  normalizePendingRequests(
    snapshot.kind === "requests"
      ? snapshot.requests.map(pendingRequestSummary)
      : snapshot.questionIds.map(
          (id) =>
            existingById.get(id) ?? {
              id,
              kind: "user_input" as const,
              createdAt: fallbackCreatedAt,
              blocking: true,
            },
        ),
  );

export interface FollowQuestionState {
  readonly pending: Map<RuntimeRequestId, OrchestrationV2PendingRuntimeRequestSummary>;
  readonly delivered: Set<RuntimeRequestId>;
  cursor: string | undefined;
}

export const emptyFollowQuestionState = (): FollowQuestionState => ({
  pending: new Map(),
  delivered: new Set(),
  cursor: undefined,
});

export const recoverFollowQuestionState = (input: {
  readonly remote: OrchestrationV2RemoteTaskChild | undefined;
  readonly queuedMessageIds: ReadonlyArray<string>;
  readonly messagePrefix: string;
  readonly fallbackCreatedAt: DateTime.Utc;
}): FollowQuestionState => {
  const state = emptyFollowQuestionState();
  if (input.remote === undefined) return state;
  for (const request of pendingRequestsOf(input.remote)) state.pending.set(request.id, request);
  for (const messageId of input.queuedMessageIds) {
    if (!messageId.startsWith(input.messagePrefix)) continue;
    const rawRequestId = messageId.slice(input.messagePrefix.length);
    if (rawRequestId.trim() === "") continue;
    const requestId = RuntimeRequestId.make(rawRequestId);
    state.pending.set(
      requestId,
      state.pending.get(requestId) ?? {
        id: requestId,
        kind: "user_input",
        createdAt: input.fallbackCreatedAt,
        blocking: true,
      },
    );
    state.delivered.add(requestId);
  }
  return state;
};

const cursorSummary = (request: OrchestrationV2PendingRuntimeRequestSummary) => ({
  id: request.id,
  kind: request.kind,
  createdAt: DateTime.toEpochMillis(request.createdAt),
  ...(request.blocking === undefined ? {} : { blocking: request.blocking }),
  ...(request.userOnly === undefined ? {} : { userOnly: request.userOnly }),
  ...(request.runId === undefined ? {} : { runId: request.runId }),
});

export const pendingRequestsCursorOf = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
) =>
  canonicalJsonDigest({
    pendingRuntimeRequests: normalizePendingRequests(requests).map(cursorSummary),
  });

export const pendingRequestIdsCursorOf = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
) => canonicalJsonDigest(normalizePendingRequests(requests).map((request) => request.id));

export const blockingQuestionIdsCursorOf = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
) =>
  canonicalJsonDigest(
    normalizePendingRequests(requests)
      .filter((request) => request.kind === "user_input" && request.blocking !== false)
      .map((request) => request.id),
  );

export const pendingRequestsMatchCursor = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  cursor: string,
) =>
  pendingRequestsCursorOf(requests) === cursor ||
  pendingRequestIdsCursorOf(requests) === cursor ||
  blockingQuestionIdsCursorOf(requests) === cursor;

export const pendingRequestsOf = (
  remote:
    | {
        readonly pendingRuntimeRequest?: OrchestrationV2PendingRuntimeRequestSummary | undefined;
        readonly pendingRuntimeRequests?:
          | ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>
          | undefined;
      }
    | undefined,
): ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary> => {
  if (remote === undefined) return [];
  return (
    remote.pendingRuntimeRequests ??
    (remote.pendingRuntimeRequest === undefined ? [] : [remote.pendingRuntimeRequest])
  );
};

export function samePendingRequestSummary(
  left: OrchestrationV2PendingRuntimeRequestSummary | undefined,
  right: OrchestrationV2PendingRuntimeRequestSummary | undefined,
) {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.blocking === right.blocking &&
    left.userOnly === right.userOnly &&
    left.runId === right.runId &&
    DateTime.toEpochMillis(left.createdAt) === DateTime.toEpochMillis(right.createdAt)
  );
}

const byId = (
  left: OrchestrationV2PendingRuntimeRequestSummary,
  right: OrchestrationV2PendingRuntimeRequestSummary,
) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

export const normalizePendingRequests = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
) => requests.toSorted(byId);

export const samePendingRequests = (
  left: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  right: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
) => {
  if (left.length !== right.length) return false;
  const leftSorted = normalizePendingRequests(left);
  const rightSorted = normalizePendingRequests(right);
  return leftSorted.every((request, index) =>
    samePendingRequestSummary(request, rightSorted[index]),
  );
};

export const primaryPendingRequest = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
): OrchestrationV2PendingRuntimeRequestSummary | undefined =>
  requests.toSorted(
    (left, right) =>
      Number(left.kind === "user_input") - Number(right.kind === "user_input") ||
      DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt) ||
      byId(left, right),
  )[0];

export const remoteChildWithoutPendingRequests = <Remote extends OrchestrationV2RemoteTaskChild>(
  remote: Remote,
): Omit<Remote, "pendingRuntimeRequest" | "pendingRuntimeRequests"> => {
  const {
    pendingRuntimeRequest: _pending,
    pendingRuntimeRequests: _pendingAll,
    ...visible
  } = remote;
  return visible;
};

export const pendingQuestionRequestIdsOf = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
): ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary["id"]> =>
  requests
    .filter((request) => request.kind === "user_input" && request.blocking !== false)
    .map((request) => request.id);

export const pendingRequestsNeedParentRead = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  delivered: ReadonlySet<RuntimeRequestId>,
  completionWake: string | undefined,
  terminal: boolean,
  hasRun: boolean,
) =>
  !terminal &&
  hasRun &&
  completionWake === "settled_only" &&
  requests.some(
    (request) =>
      !delivered.has(request.id) &&
      request.kind === "user_input" &&
      request.userOnly !== true &&
      request.blocking !== false,
  );

export const wakeablePendingQuestions = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  delivered: ReadonlySet<RuntimeRequestId>,
  completionWake: string | undefined,
  parentActive: boolean,
  terminal: boolean,
) =>
  terminal
    ? []
    : requests.filter(
        (request) =>
          !delivered.has(request.id) &&
          request.kind === "user_input" &&
          request.userOnly !== true &&
          !(completionWake === "settled_only" && request.blocking !== false && parentActive),
      );

export const deliveredPendingIdsAfterSync = (
  requests: ReadonlyArray<OrchestrationV2PendingRuntimeRequestSummary>,
  delivered: ReadonlySet<RuntimeRequestId>,
  wakeableIds: ReadonlySet<RuntimeRequestId>,
  archived: boolean,
  existingMessageIds: ReadonlySet<RuntimeRequestId>,
) => {
  const marked = new Set<RuntimeRequestId>();
  for (const request of requests) {
    if (delivered.has(request.id)) continue;
    if (request.kind !== "user_input" || request.userOnly === true) {
      marked.add(request.id);
      continue;
    }
    if (!wakeableIds.has(request.id)) continue;
    if (archived || existingMessageIds.has(request.id)) marked.add(request.id);
  }
  return marked;
};
