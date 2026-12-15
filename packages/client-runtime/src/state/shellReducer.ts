import type {
  OrchestrationProjectShell,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
  ThreadId,
} from "@t3tools/contracts";
import { sameData } from "./sameData.ts";

export function sameThreadPullRequests(
  left: OrchestrationV2ThreadShell["pullRequests"],
  right: OrchestrationV2ThreadShell["pullRequests"],
): boolean {
  return left === right || sameData(left, right);
}

/**
 * Links are compared apart from the rest of the row because a deferred snapshot arrives without
 * them; such a row keeps its links until they fill in. Pass `deferredLinks: false` for a snapshot
 * whose rows carry their links, so an omitted field is not filled from the previous row.
 */
export function reuseUnchangedThreadShells(
  previous: OrchestrationV2ShellSnapshot | null,
  next: OrchestrationV2ShellSnapshot,
  deferredLinks = true,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous.threads.length === 0) return next;
  const previousById = new Map(previous.threads.map((thread) => [thread.id, thread] as const));
  let changed = false;
  const threads = next.threads.map((thread) => {
    const prior = previousById.get(thread.id);
    if (prior === undefined) return thread;
    const candidate =
      deferredLinks && thread.pullRequests === undefined && prior.pullRequests !== undefined
        ? { ...thread, pullRequests: prior.pullRequests }
        : thread;
    const retained = sameData(prior, candidate) ? prior : candidate;
    if (retained !== thread) changed = true;
    return retained;
  });
  return changed ? { ...next, threads } : next;
}

export interface ShellThreadReplacementHint {
  readonly previous: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly index: number;
  readonly threadId: ThreadId;
  readonly previousThread: OrchestrationV2ThreadShell;
  readonly nextThread: OrchestrationV2ThreadShell;
}

const shellThreadReplacementHints = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ShellThreadReplacementHint
>();

export function getShellThreadReplacementHint(
  previous: ReadonlyArray<OrchestrationV2ThreadShell>,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
): ShellThreadReplacementHint | undefined {
  const hint = shellThreadReplacementHints.get(next);
  return hint?.previous === previous ? hint : undefined;
}

const isThreadShell = (value: unknown): value is OrchestrationV2ThreadShell =>
  typeof value === "object" && value !== null && "lineage" in value && "projectId" in value;

export function recordShellThreadReplacement(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
  index: number,
): void {
  const previousThread = previous[index];
  const nextThread = next[index];
  if (!isThreadShell(previousThread) || !isThreadShell(nextThread)) return;
  shellThreadReplacementHints.set(next as ReadonlyArray<OrchestrationV2ThreadShell>, {
    previous: previous as ReadonlyArray<OrchestrationV2ThreadShell>,
    index,
    threadId: nextThread.id,
    previousThread,
    nextThread,
  });
}

function upsertById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
  existingIndex?: number,
): ReadonlyArray<T> {
  const index =
    existingIndex !== undefined
      ? existingIndex
      : items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) return [...items, item];
  if (items[index] === item) return items;
  const next = items.slice();
  next[index] = item;
  recordShellThreadReplacement(items, next, index);
  return next;
}

function withoutThreadIfPresent(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  threadId: ThreadId,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return threads.some((thread) => thread.id === threadId)
    ? threads.filter((thread) => thread.id !== threadId)
    : threads;
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  const isEnrichment = options !== undefined;
  const resolvedRootSet = isEnrichment ? new Set(options.resolvedRepositoryIdentityRoots) : null;

  if (isEnrichment) {
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    const projects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        // Refreshes re-resolve every root; an unchanged identity keeps the project's identity
        // so every subscriber (each pull request row, the sidebar) skips re-rendering.
        if (sameData(project.repositoryIdentity, candidate.repositoryIdentity)) {
          return project;
        }
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      return project;
    });
    return projects.every((project, index) => project === previous.projects[index])
      ? previous
      : { ...previous, projects };
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  // Project atoms and shell persistence compare by reference, so unchanged projects keep their objects.
  const projects = next.projects.map((project) => {
    const prior = previousById.get(project.id);
    const merged = retainRepositoryIdentity(prior, project);
    return prior !== undefined && sameData(prior, merged) ? prior : merged;
  });
  const unchanged =
    projects.length === previous.projects.length &&
    projects.every((project, index) => project === previous.projects[index]);
  return { ...next, projects: unchanged ? previous.projects : projects };
}

export function applyShellStreamThreadPatch(
  existing: OrchestrationV2ThreadShell,
  patch: OrchestrationV2ThreadShellPatch,
): OrchestrationV2ThreadShell {
  let next: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    next ??= { ...existing };
    next[key] = value;
  }
  if (next === undefined) return existing;
  const patched = next as OrchestrationV2ThreadShell;
  return sameData(existing, patched) ? existing : patched;
}

export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: ShellStreamEvent,
): OrchestrationV2ShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "cursor":
      return { ...snapshot, snapshotSequence: event.sequence };
    case "project.updated": {
      // Enrichment is async. A project mutation can land with null
      // repositoryIdentity while an earlier snapshot already resolved it.
      // Keep the prior identity for the same workspace root so multi-env
      // grouping does not split until a full snapshot refresh arrives.
      const previous = snapshot.projects.find((project) => project.id === event.project.id);
      const project = retainRepositoryIdentity(previous, event.project);
      return {
        ...snapshot,
        projects: upsertById(snapshot.projects, project),
        snapshotSequence: event.sequence,
      };
    }
    case "project.removed":
      return {
        ...snapshot,
        projects: snapshot.projects.filter((project) => project.id !== event.projectId),
        snapshotSequence: event.sequence,
      };
    case "thread.updated": {
      const existingIndex =
        event.location === "active"
          ? snapshot.threads.findIndex((thread) => thread.id === event.thread.id)
          : -1;
      const existing = existingIndex === -1 ? undefined : snapshot.threads[existingIndex];
      if (existing !== undefined && sameData(existing, event.thread)) {
        return { ...snapshot, snapshotSequence: event.sequence };
      }
      return {
        ...snapshot,
        threads:
          event.location === "active"
            ? upsertById(snapshot.threads, event.thread, existingIndex)
            : withoutThreadIfPresent(snapshot.threads, event.thread.id),
        // The archive has its own bounded query/subscription. Older servers may
        // still send archive-located deltas here; remove them from the normal
        // shell instead of growing its persisted cache again.
        archivedThreads: withoutThreadIfPresent(snapshot.archivedThreads, event.thread.id),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.patched": {
      if (event.location !== "active") {
        return {
          ...snapshot,
          threads: withoutThreadIfPresent(snapshot.threads, event.threadId),
          archivedThreads: withoutThreadIfPresent(snapshot.archivedThreads, event.threadId),
          snapshotSequence: event.sequence,
        };
      }
      const existingIndex = snapshot.threads.findIndex((thread) => thread.id === event.threadId);
      const existing = existingIndex === -1 ? undefined : snapshot.threads[existingIndex];
      if (existing === undefined) return snapshot;
      const patched = applyShellStreamThreadPatch(existing, event.patch);
      if (patched === existing) {
        return { ...snapshot, snapshotSequence: event.sequence };
      }
      return {
        ...snapshot,
        threads: upsertById(snapshot.threads, patched, existingIndex),
        archivedThreads: withoutThreadIfPresent(snapshot.archivedThreads, event.threadId),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.removed":
      return {
        ...snapshot,
        threads: snapshot.threads.filter((thread) => thread.id !== event.threadId),
        archivedThreads: snapshot.archivedThreads.filter((thread) => thread.id !== event.threadId),
        snapshotSequence: event.sequence,
      };
    default:
      return snapshot;
  }
}

/** Index a collection lazily and materialize it only if a delta changes its rows. */
function batchRows<T extends { readonly id: unknown }>(rows: ReadonlyArray<T>) {
  let byId: Map<T["id"], T> | undefined;
  let positions: Map<T["id"], number> | undefined;
  let changed = false;
  let replacement: { readonly id: T["id"]; readonly previous: T; readonly next: T } | undefined;
  let replacementInvalid = false;
  const index = () => {
    if (byId === undefined) {
      byId = new Map();
      positions = new Map();
      for (const [position, row] of rows.entries()) {
        byId.set(row.id, row);
        positions.set(row.id, position);
      }
    }
    return byId;
  };
  return {
    get: (id: T["id"]) => index().get(id),
    set: (row: T) => {
      const previous = index().get(row.id);
      if (previous === undefined) {
        replacementInvalid = true;
      } else if (previous !== row) {
        if (replacement === undefined) {
          replacement = { id: row.id, previous, next: row };
        } else if (replacement.id === row.id) {
          replacement = { id: row.id, previous: replacement.previous, next: row };
        } else {
          replacementInvalid = true;
        }
      }
      index().set(row.id, row);
      changed = true;
    },
    remove: (id: T["id"]) => {
      if (index().delete(id)) {
        changed = true;
        replacementInvalid = true;
      }
    },
    finish: () => {
      if (!changed) return rows;
      const next = Array.from(index().values());
      if (
        !replacementInvalid &&
        replacement !== undefined &&
        replacement.previous !== replacement.next &&
        next.length === rows.length
      ) {
        const position = positions?.get(replacement.id);
        if (
          position !== undefined &&
          rows[position] === replacement.previous &&
          next[position] === replacement.next
        ) {
          recordShellThreadReplacement(rows, next, position);
        }
      }
      return next;
    },
  };
}

export type ShellStreamEvent = Extract<
  OrchestrationV2ShellStreamItem,
  { readonly sequence: number }
>;

/** Apply ordered deltas and report if a patch arrived for a thread absent from the local snapshot. */
export function applyShellStreamEventsWithStatus(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly missingPatchTarget: boolean;
} {
  if (events.length === 1) {
    const event = events[0]!;
    if (
      event.kind === "thread.patched" &&
      event.location === "active" &&
      event.sequence > snapshot.snapshotSequence &&
      !snapshot.threads.some((thread) => thread.id === event.threadId)
    ) {
      return { snapshot, missingPatchTarget: true };
    }
    return { snapshot: applyShellStreamEvent(snapshot, event), missingPatchTarget: false };
  }
  const projects = batchRows(snapshot.projects);
  const threads = batchRows(snapshot.threads);
  const archivedThreads = batchRows(snapshot.archivedThreads);
  let sequence = snapshot.snapshotSequence;
  let missingPatchTarget = false;
  for (const event of events) {
    if (event.sequence <= sequence) continue;
    switch (event.kind) {
      case "cursor":
        break;
      case "project.updated":
        projects.set(retainRepositoryIdentity(projects.get(event.project.id), event.project));
        break;
      case "project.removed":
        projects.remove(event.projectId);
        break;
      case "thread.updated": {
        const id = event.thread.id;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous !== undefined && sameData(previous, event.thread)) break;
          threads.set(event.thread);
        } else {
          threads.remove(id);
        }
        // Legacy archive deltas remove rows from the shell; the archive is queried separately.
        archivedThreads.remove(id);
        break;
      }
      case "thread.patched": {
        const id = event.threadId;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous === undefined) {
            missingPatchTarget = true;
            break;
          }
          const patched = applyShellStreamThreadPatch(previous, event.patch);
          if (patched !== previous) threads.set(patched);
        } else {
          threads.remove(id);
        }
        archivedThreads.remove(id);
        break;
      }
      case "thread.removed":
        threads.remove(event.threadId);
        archivedThreads.remove(event.threadId);
        break;
      default:
        continue;
    }
    if (missingPatchTarget) break;
    sequence = event.sequence;
  }
  if (sequence === snapshot.snapshotSequence) {
    return { snapshot, missingPatchTarget };
  }
  return {
    snapshot: {
      ...snapshot,
      snapshotSequence: sequence,
      projects: projects.finish(),
      threads: threads.finish(),
      archivedThreads: archivedThreads.finish(),
    },
    missingPatchTarget,
  };
}

/** Apply ordered deltas with one index and at most one new array per collection. */
export function applyShellStreamEvents(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): OrchestrationV2ShellSnapshot {
  return applyShellStreamEventsWithStatus(snapshot, events).snapshot;
}
