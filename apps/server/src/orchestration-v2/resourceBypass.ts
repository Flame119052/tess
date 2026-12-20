import type { OrchestrationV2AppThread, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

type ThreadLookup<E = never> = {
  readonly findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E>;
};

const MAX_ANCESTOR_DEPTH = 32;

/**
 * The thread and each ancestor above it that shares its resource-queue bypass
 * scope, stopping where the chain breaks. Subagent children and threads an
 * agent launched inherit; forks, side chats and workflow steps do not, and a
 * delegated thread's remote parent is out of reach here.
 */
const threadAndAncestors = Effect.fn("resourceBypass.threadAndAncestors")(function* <E>(
  lookup: ThreadLookup<E>,
  threadId: ThreadId,
) {
  const chain: Array<ThreadId> = [];
  let current: ThreadId | null = threadId;
  while (current !== null && chain.length < MAX_ANCESTOR_DEPTH) {
    chain.push(current);
    const thread: OrchestrationV2AppThread | null = yield* lookup
      .findThread(current)
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    current = bypassParentOf(thread);
  }
  return chain;
});

/**
 * The next hop of a thread's bypass scope, or null at its root. Only real
 * delegated work inherits: a subagent child or a thread its parent's agent
 * launched. A thread delegated from a linked environment inherits the grant
 * its `delegatedFrom` mirrors instead, which ends the local walk.
 */
const bypassParentOf = (thread: OrchestrationV2AppThread | null): ThreadId | null => {
  if (thread === null) return null;
  if (thread.lineage?.relationshipToParent === "subagent") {
    return thread.lineage.parentThreadId;
  }
  return thread.launchedByThreadId ?? null;
};

/** True when the thread or a thread in its bypass scope opted out of resource queuing. */
export const threadBypassesResourceQueue = Effect.fn("resourceBypass.threadBypassesResourceQueue")(
  function* <E>(lookup: ThreadLookup<E>, threadId: ThreadId) {
    let current: ThreadId | null = threadId;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current !== null; depth += 1) {
      const thread: OrchestrationV2AppThread | null = yield* lookup
        .findThread(current)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (thread === null) return false;
      if (thread.bypassResourceQueue === true) return true;
      // A delegated thread's grant is mirrored on `delegatedFrom` by the
      // environment that owns its parent; it is the scope's terminal state.
      if (thread.delegatedFrom != null) return thread.delegatedFrom.resourceBypass === true;
      current = bypassParentOf(thread);
    }
    return false;
  },
);

/** True when `candidate` is `ancestor` itself or one of its descendants. */
export const threadIsSelfOrDescendant = Effect.fn("resourceBypass.threadIsSelfOrDescendant")(
  function* <E>(lookup: ThreadLookup<E>, candidate: ThreadId, ancestor: ThreadId) {
    const chain = yield* threadAndAncestors(lookup, candidate);
    return chain.includes(ancestor);
  },
);
