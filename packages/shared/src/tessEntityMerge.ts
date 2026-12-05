import type {
  TessEntityArtifact,
  TessEntityConversationSnapshot,
  TessEntityPortableState,
  TessEntityProactiveState,
  TessTraceMessage,
} from "@t3tools/contracts";

/**
 * Entity changes carry whole portable snapshots because the kernel database is opaque. Most of
 * Tess's runtime state is still logically mergeable, and this helper is deliberately conservative:
 * the committed generation wins scalar conflicts, while keyed records and conversation suffixes
 * from the fenced branch are preserved exactly once.
 */
const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
};

const maxIso = (left: string, right: string) => (left >= right ? left : right);

const uniqueBy = <A>(values: ReadonlyArray<A>, key: (value: A) => string): A[] => {
  const seen = new Set<string>();
  const out: A[] = [];
  for (const value of values) {
    const id = key(value);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(value);
  }
  return out;
};

const mergeKeyed = <A>(
  committed: ReadonlyArray<A>,
  divergent: ReadonlyArray<A>,
  key: (value: A) => string,
): A[] => {
  const byKey = new Map<string, A>();
  for (const value of committed) byKey.set(key(value), value);
  const additions: A[] = [];
  for (const value of divergent) {
    const id = key(value);
    if (!byKey.has(id)) additions.push(value);
  }
  return [...committed, ...additions];
};

const commonPrefixLength = (
  left: ReadonlyArray<TessTraceMessage>,
  right: ReadonlyArray<TessTraceMessage>,
) => {
  let index = 0;
  while (
    index < left.length &&
    index < right.length &&
    stableStringify(left[index]) === stableStringify(right[index])
  ) {
    index += 1;
  }
  return index;
};

/** Items in `branch` that are not already accounted for in `committed`, preserving repeated turns. */
const multisetDifference = (
  branch: ReadonlyArray<TessTraceMessage>,
  committed: ReadonlyArray<TessTraceMessage>,
) => {
  const counts = new Map<string, number>();
  for (const message of committed) {
    const key = stableStringify(message);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const additions: TessTraceMessage[] = [];
  for (const message of branch) {
    const key = stableStringify(message);
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      counts.set(key, count - 1);
    } else {
      additions.push(message);
    }
  }
  return additions;
};

const mergeMessages = (
  committed: ReadonlyArray<TessTraceMessage>,
  divergent: ReadonlyArray<TessTraceMessage>,
) => {
  const prefix = commonPrefixLength(committed, divergent);
  const additions = multisetDifference(divergent.slice(prefix), committed.slice(prefix));
  return [...committed, ...additions];
};

const mergeConversation = (
  committed: TessEntityConversationSnapshot,
  divergent: TessEntityConversationSnapshot,
): TessEntityConversationSnapshot => ({
  sessionId: committed.sessionId,
  messages: mergeMessages(committed.messages, divergent.messages),
  updatedAt: maxIso(committed.updatedAt, divergent.updatedAt),
});

const mergeConversations = (
  committed: TessEntityPortableState["conversations"],
  divergent: TessEntityPortableState["conversations"],
) => {
  const committedById = new Map(
    committed.map((conversation) => [conversation.sessionId, conversation]),
  );
  const mergedCommitted = committed.map((conversation) => {
    const other = divergent.find((candidate) => candidate.sessionId === conversation.sessionId);
    return other === undefined ? conversation : mergeConversation(conversation, other);
  });
  const additions = divergent.filter((conversation) => !committedById.has(conversation.sessionId));
  return [...mergedCommitted, ...additions];
};

const mergeProactive = (
  committed: TessEntityProactiveState,
  divergent: TessEntityProactiveState,
): TessEntityProactiveState => ({
  suggestions: mergeKeyed(
    committed.suggestions,
    divergent.suggestions,
    (suggestion) => suggestion.id,
  ),
  lastCreatedMs:
    committed.lastCreatedMs === null
      ? divergent.lastCreatedMs
      : divergent.lastCreatedMs === null
        ? committed.lastCreatedMs
        : Math.max(committed.lastCreatedMs, divergent.lastCreatedMs),
  nextId: Math.max(committed.nextId, divergent.nextId),
});

const mergeArtifacts = (
  committed: ReadonlyArray<TessEntityArtifact>,
  divergent: ReadonlyArray<TessEntityArtifact>,
) =>
  mergeKeyed(committed, divergent, (artifact) => artifact.path)
    .slice()
    .sort((left, right) => left.path.localeCompare(right.path));

/**
 * Merges a fenced offline branch into the committed generation. Opaque scalar/database conflicts
 * intentionally stay with `committed`: correctness of ownership beats inventing serialized SQLite
 * merges. Turn text, pending work, artifacts with disjoint paths, tombstones, and small keyed state
 * are unioned deterministically, which is what makes disconnected voice turns come back once.
 */
export const mergeTessEntityPortableStates = (
  committed: TessEntityPortableState,
  divergent: TessEntityPortableState,
): TessEntityPortableState => ({
  ...((committed.settings ?? divergent.settings)
    ? { settings: committed.settings ?? divergent.settings }
    : {}),
  conversations: mergeConversations(committed.conversations, divergent.conversations),
  sessionStatuses: mergeKeyed(
    committed.sessionStatuses,
    divergent.sessionStatuses,
    (status) => status.sessionId,
  ).map((status) => {
    const other = divergent.sessionStatuses.find(
      (candidate) => candidate.sessionId === status.sessionId,
    );
    return other === undefined
      ? status
      : { ...status, maintainSession: status.maintainSession || other.maintainSession };
  }),
  pendingConfirmations: mergeKeyed(
    committed.pendingConfirmations,
    divergent.pendingConfirmations,
    (confirmation) => confirmation.confirmationId,
  ),
  proactive: mergeProactive(committed.proactive, divergent.proactive),
  live: {
    enabled: committed.live.enabled,
    focusedThreadId: committed.live.focusedThreadId ?? divergent.live.focusedThreadId,
    focusedProjectId: committed.live.focusedProjectId ?? divergent.live.focusedProjectId,
    threads: mergeKeyed(
      committed.live.threads,
      divergent.live.threads,
      (thread) => thread.threadId,
    ),
    projects: mergeKeyed(
      committed.live.projects,
      divergent.live.projects,
      (project) => project.projectId,
    ),
    running: mergeKeyed(committed.live.running, divergent.live.running, (work) => work.key),
    items: mergeKeyed(committed.live.items, divergent.live.items, (item) => item.id),
  },
  work: mergeKeyed(committed.work, divergent.work, (work) => work.workId),
  ...((committed.kernelDatabase ?? divergent.kernelDatabase)
    ? { kernelDatabase: committed.kernelDatabase ?? divergent.kernelDatabase }
    : {}),
  artifacts: mergeArtifacts(committed.artifacts, divergent.artifacts),
  partialReplies: uniqueBy(
    mergeKeyed(committed.partialReplies, divergent.partialReplies, (reply) => reply.replyId),
    (reply) => reply.replyId,
  ),
  erasureTombstones: mergeKeyed(
    committed.erasureTombstones,
    divergent.erasureTombstones,
    (tombstone) => tombstone.tombstoneId,
  ),
});
