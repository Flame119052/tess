import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { v2Now, v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  decodeShellSnapshotDeferringPullRequests,
  type DeferredShellSnapshot,
} from "./shellPullRequests.ts";
import {
  applyShellStreamEvent,
  applyShellStreamEvents,
  applyShellStreamEventsWithStatus,
  applyShellStreamThreadPatch,
  getShellArrayReplacementIndex,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
} from "./shellReducer.ts";

const repositoryIdentity = {
  canonicalKey: "github.com/example/repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/repo.git",
  },
};

describe("applyShellStreamEvent", () => {
  it("ignores stale project updates without mutating the snapshot", () => {
    const snapshotWithProject = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [v2Project],
    };

    for (const sequence of [3, 4]) {
      const next = applyShellStreamEvent(snapshotWithProject, {
        kind: "project.updated",
        sequence,
        project: { ...v2Project, title: "Stale Title" },
      });

      expect(next).toBe(snapshotWithProject);
      expect(next.snapshotSequence).toBe(4);
      expect(next.projects[0]?.title).toBe(v2Project.title);
    }
  });

  it("keeps prior repositoryIdentity when a delta arrives with null identity", () => {
    const withIdentity = applyShellStreamEvent(v2ShellSnapshot, {
      kind: "project.updated",
      sequence: 1,
      project: { ...v2Project, repositoryIdentity },
    });
    expect(withIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);

    const withoutIdentity = applyShellStreamEvent(withIdentity, {
      kind: "project.updated",
      sequence: 2,
      project: { ...v2Project, title: "Still same root", repositoryIdentity: null },
    });
    expect(withoutIdentity.projects[0]?.title).toBe("Still same root");
    expect(withoutIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });

  it("authoritative lower-sequence reset replaces client-ahead structural state", () => {
    const unchanged = { ...v2Project, id: ProjectId.make("project-unchanged"), repositoryIdentity };
    const previous = {
      ...v2ShellSnapshot,
      snapshotSequence: 9,
      projects: [{ ...v2Project, title: "Client ahead", repositoryIdentity }, unchanged],
      threads: [{ ...v2ThreadShell, title: "Local-only thread" }],
    };
    const next = mergeShellSnapshotProjects(previous, {
      ...v2ShellSnapshot,
      snapshotSequence: 3,
      projects: [
        { ...v2Project, title: "Server reset", repositoryIdentity: null },
        { ...unchanged, scripts: [...unchanged.scripts] },
      ],
      threads: [{ ...v2ThreadShell, title: "Server thread" }],
    });

    expect(next.snapshotSequence).toBe(3);
    expect(next.projects[0]?.title).toBe("Server reset");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
    expect(next.projects[1]).toBe(unchanged);
    expect(
      mergeShellSnapshotProjects(next, { ...v2ShellSnapshot, projects: [...next.projects] })
        .projects,
    ).toBe(next.projects);
    expect(next.threads[0]?.title).toBe("Server thread");
  });

  it("takes identity from a lower-sequence enrichment without reverting live thread state", () => {
    const previous = {
      ...v2ShellSnapshot,
      snapshotSequence: 5,
      projects: [{ ...v2Project, repositoryIdentity: null }],
      threads: [{ ...v2ThreadShell, title: "Newest title" }],
    };
    const next = mergeShellSnapshotProjects(
      previous,
      {
        ...v2ShellSnapshot,
        snapshotSequence: 4,
        projects: [{ ...v2Project, repositoryIdentity }],
        threads: [{ ...v2ThreadShell, title: "Stale title" }],
      },
      { resolvedRepositoryIdentityRoots: [v2Project.workspaceRoot] },
    );

    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]?.title).toBe("Newest title");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });
});

describe("reuseUnchangedThreadShells", () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 3,
    url: "https://github.com/pingdotgg/t3code/pull/3",
    source: "agent",
    linkedAt: "2026-06-20T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };
  const linked = { ...v2ThreadShell, pullRequests: [link] };
  const other = { ...v2ThreadShell, id: ThreadId.make("thread-other"), title: "Other" };

  it("keeps the previous object for an unchanged row, even without its deferred links", () => {
    const previous = { ...v2ShellSnapshot, threads: [linked, other] };
    const { pullRequests: _links, ...withoutLinks } = linked;
    const next = reuseUnchangedThreadShells(previous, {
      ...v2ShellSnapshot,
      snapshotSequence: 5,
      threads: [withoutLinks, { ...other, title: "Renamed" }],
    });
    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]).toBe(linked);
    expect(next.threads[1]).not.toBe(other);
    expect(next.threads[1]?.title).toBe("Renamed");
  });
});

describe("applyShellStreamEvents", () => {
  const row = (id: string) => ({ ...v2ThreadShell, id: ThreadId.make(id) });
  const a = row("a");
  const b = row("b");
  const unchanged = row("unchanged");
  const archived = row("archived");
  const oldArchive = row("old-archive");
  const added = row("new");
  const c = row("c");
  const update = (
    sequence: number,
    thread: typeof v2ThreadShell,
    location: "active" | "archive" = "active",
  ): ShellStreamEvent => ({ kind: "thread.updated", sequence, location, thread });
  const remove = (sequence: number, thread: typeof v2ThreadShell): ShellStreamEvent => ({
    kind: "thread.removed",
    sequence,
    location: "active",
    threadId: thread.id,
  });
  const patch = (
    sequence: number,
    threadId: typeof a.id,
    fields: Extract<ShellStreamEvent, { readonly kind: "thread.patched" }>["patch"],
  ): ShellStreamEvent => ({
    kind: "thread.patched",
    sequence,
    location: "active",
    threadId,
    patch: fields,
  });
  // Two unknown events make hasSingleRowEvent false and are rejected by the small-patch
  // fast path, while the indexed loop ignores unknown kinds without advancing the cursor.
  const indexedFallback = (snapshot: OrchestrationV2ShellSnapshot): Array<ShellStreamEvent> => [
    { kind: "future.event", sequence: snapshot.snapshotSequence + 1 } as never,
    { kind: "future.event", sequence: snapshot.snapshotSequence + 1 } as never,
  ];
  const expectIndexedEquivalence = (
    seed: OrchestrationV2ShellSnapshot,
    events: ReadonlyArray<ShellStreamEvent>,
    actual: ReturnType<typeof applyShellStreamEventsWithStatus>,
  ) => {
    const indexed = applyShellStreamEventsWithStatus(seed, [...events, ...indexedFallback(seed)]);
    expect(actual.missingPatchTarget).toBe(indexed.missingPatchTarget);
    expect(actual.snapshot).toEqual(indexed.snapshot);
    expect(actual.snapshot === seed).toBe(indexed.snapshot === seed);
    expect(actual.snapshot.threads === seed.threads).toBe(
      indexed.snapshot.threads === seed.threads,
    );
    expect(actual.snapshot.projects === seed.projects).toBe(
      indexed.snapshot.projects === seed.projects,
    );
    expect(actual.snapshot.archivedThreads === seed.archivedThreads).toBe(
      indexed.snapshot.archivedThreads === seed.archivedThreads,
    );
    expect(actual.snapshot.threads.map((thread, index) => thread === seed.threads[index])).toEqual(
      indexed.snapshot.threads.map((thread, index) => thread === seed.threads[index]),
    );
  };

  it("matches sequential mixed deltas, including remove/reinsert order and stale events", () => {
    const otherProject = { ...v2Project, id: ProjectId.make("other-project") };
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [{ ...v2Project, repositoryIdentity }, otherProject],
      threads: [a, b, unchanged],
      archivedThreads: [archived, oldArchive],
    };
    const events: Array<ShellStreamEvent> = [
      update(5, { ...b, title: "Renamed" }),
      remove(5, a),
      remove(6, a),
      update(7, a),
      update(8, b, "archive"),
      update(9, archived),
      update(10, oldArchive, "archive"),
      update(11, added),
      remove(12, { ...a, id: ThreadId.make("missing") }),
      remove(11, added),
      remove(13, added),
      update(14, added),
      update(15, { ...archived }),
      { kind: "project.updated", sequence: 16, project: { ...v2Project, title: "Updated" } },
      { kind: "project.updated", sequence: 17, project: { ...v2Project, workspaceRoot: "/moved" } },
      { kind: "project.removed", sequence: 18, projectId: v2Project.id },
      { kind: "project.updated", sequence: 19, project: v2Project },
    ];
    const sequential = events.reduce(applyShellStreamEvent, seed);
    const next = applyShellStreamEvents(seed, events);
    expect(next).toEqual(sequential);
    expect(next.threads.map((row) => row.id)).toEqual([unchanged.id, a.id, archived.id, added.id]);
    expect(next.threads[0]).toBe(unchanged);
    expect(next.threads[2]).toBe(archived);
    expect(next.projects[0]).toBe(otherProject);
    expect(next.archivedThreads).toEqual([]);
    expect(seed.threads).toEqual([a, b, unchanged]);
    expect(seed.archivedThreads).toEqual([archived, oldArchive]);
    // Identity retention must use the latest project in this batch.
    expect(applyShellStreamEvents(seed, events.slice(0, 14)).projects[0]?.repositoryIdentity).toBe(
      repositoryIdentity,
    );
    expect(
      applyShellStreamEvents(seed, events.slice(0, 15)).projects[0]?.repositoryIdentity,
    ).toBeNull();
  });

  it("keeps collection identities for equal rows and rejects stale deltas without indexing", () => {
    const seed = { ...v2ShellSnapshot, threads: [a, b], snapshotSequence: 4 };
    const next = applyShellStreamEvents(seed, [update(5, { ...a }), update(6, { ...b })]);
    expect(next).toEqual(
      [update(5, { ...a }), update(6, { ...b })].reduce(applyShellStreamEvent, seed),
    );
    expect(next.threads).toBe(seed.threads);
    expect(next.projects).toBe(seed.projects);
    expect(next.archivedThreads).toBe(seed.archivedThreads);
    expect(next.snapshotSequence).toBe(6);
    expect(applyShellStreamEvents(seed, [remove(3, a), update(4, b)])).toBe(seed);
    expect(applyShellStreamEvents(seed, [])).toBe(seed);
  });

  it("handles cursor heartbeats and sparse thread.patched deltas preserving untouched fields", () => {
    const later = DateTime.makeUnsafe(DateTime.toEpochMillis(v2Now) + 5_000);
    const tracked = {
      ...a,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [ProviderInstanceId.make("codex")],
    };
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      threads: [tracked, b],
      archivedThreads: [archived],
    };

    const afterCursor = applyShellStreamEvent(seed, { kind: "cursor", sequence: 5 });
    expect(afterCursor.snapshotSequence).toBe(5);
    expect(afterCursor.threads).toBe(seed.threads);
    expect(afterCursor.projects).toBe(seed.projects);
    expect(afterCursor.archivedThreads).toBe(seed.archivedThreads);
    expect(applyShellStreamEvent(afterCursor, { kind: "cursor", sequence: 5 })).toBe(afterCursor);

    const noopPatched = applyShellStreamThreadPatch(tracked, {
      title: tracked.title,
      itemCount: tracked.itemCount,
    });
    expect(noopPatched).toBe(tracked);

    const withSubagents = applyShellStreamThreadPatch(tracked, { runningSubagentCount: 2 });
    expect(withSubagents.runningSubagentCount).toBe(2);
    expect(applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 2 })).toBe(
      withSubagents,
    );
    const zeroSubagents = applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 0 });
    expect(zeroSubagents.runningSubagentCount).toBe(0);

    const mixed: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 6 },
      {
        kind: "thread.patched",
        sequence: 7,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3, visibleItemCount: 3, lastVisitedAt: later, updatedAt: later },
      },
      {
        kind: "thread.patched",
        sequence: 8,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3 },
      },
      {
        kind: "thread.patched",
        sequence: 9,
        location: "archive",
        threadId: b.id,
        patch: { archivedAt: later },
      },
    ];
    const single = applyShellStreamEvents(seed, [
      ...mixed.slice(0, 2),
      { kind: "cursor", sequence: 8 },
    ]);
    expect(single.snapshotSequence).toBe(8);
    expect(getShellArrayReplacementIndex(seed.threads, single.threads)).toBe(0);

    const batched = applyShellStreamEvents(seed, mixed);
    const sequential = mixed.reduce(applyShellStreamEvent, seed);
    expect(batched).toEqual(sequential);
    expect(batched.snapshotSequence).toBe(9);
    expect(batched.threads).toHaveLength(1);
    expect(batched.threads[0]?.itemCount).toBe(3);
    expect(batched.threads[0]?.visibleItemCount).toBe(3);
    expect(batched.threads[0]?.lastVisitedAt).toEqual(later);
    expect(batched.threads[0]?.providerInstanceHistory).toEqual([ProviderInstanceId.make("codex")]);
  });

  it("flags missing active thread.patched targets without advancing snapshotSequence past them", () => {
    const seed = { ...v2ShellSnapshot, snapshotSequence: 4, threads: [a] };
    const missingId = ThreadId.make("missing-thread");

    const single = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 5,
        location: "active",
        threadId: missingId,
        patch: { title: "Ghost" },
      },
    ]);
    expect(single.missingPatchTarget).toBe(true);
    expect(single.snapshot).toBe(seed);

    const stale = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 4,
        location: "active",
        threadId: missingId,
        patch: { title: "Stale" },
      },
    ]);
    expect(stale.missingPatchTarget).toBe(false);
    expect(stale.snapshot).toBe(seed);

    const multi = applyShellStreamEventsWithStatus(seed, [
      update(5, { ...a, title: "Applied before gap" }),
      {
        kind: "thread.patched",
        sequence: 6,
        location: "active",
        threadId: missingId,
        patch: { title: "Missing" },
      },
      { kind: "cursor", sequence: 7 },
    ]);
    expect(multi.missingPatchTarget).toBe(true);
    expect(multi.snapshot.snapshotSequence).toBe(5);
    expect(multi.snapshot.threads[0]?.title).toBe("Applied before gap");
  });

  it("keeps small active patch batches equivalent to sequential updates", () => {
    const seed = { ...v2ShellSnapshot, snapshotSequence: 4, threads: [a, b, unchanged] };
    const events: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 5 },
      patch(6, a.id, { title: "Patched once" }),
      patch(6, a.id, { title: "Duplicate sequence" }),
      patch(7, b.id, { itemCount: 7 }),
      patch(8, unchanged.id, { title: unchanged.title }),
    ];
    const batched = applyShellStreamEventsWithStatus(seed, events);
    const sequential = events.reduce(applyShellStreamEvent, seed);
    expect(batched.missingPatchTarget).toBe(false);
    expect(batched.snapshot).toEqual(sequential);
    expect(batched.snapshot.snapshotSequence).toBe(8);
    expect(batched.snapshot.threads.map((thread) => thread.id)).toEqual([a.id, b.id, unchanged.id]);
    expect(batched.snapshot.threads[0]?.title).toBe("Patched once");
    expect(batched.snapshot.threads[1]?.itemCount).toBe(7);
    expect(batched.snapshot.threads[2]).toBe(unchanged);
    expect(batched.snapshot.projects).toBe(seed.projects);
    expect(batched.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(getShellArrayReplacementIndex(seed.threads, batched.snapshot.threads)).toBeUndefined();
    expectIndexedEquivalence(seed, events, batched);

    const noopEvents: Array<ShellStreamEvent> = [
      patch(5, a.id, { title: a.title }),
      patch(6, b.id, { title: b.title }),
    ];
    const noops = applyShellStreamEventsWithStatus(seed, noopEvents);
    expect(noops.missingPatchTarget).toBe(false);
    expect(noops.snapshot.snapshotSequence).toBe(6);
    expect(noops.snapshot.threads).toBe(seed.threads);
    expect(noops.snapshot.projects).toBe(seed.projects);
    expect(noops.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(getShellArrayReplacementIndex(seed.threads, noops.snapshot.threads)).toBeUndefined();
    expectIndexedEquivalence(seed, noopEvents, noops);

    const oneChangeEvents: Array<ShellStreamEvent> = [
      patch(5, b.id, { itemCount: 5 }),
      patch(6, a.id, { title: a.title }),
    ];
    const oneChange = applyShellStreamEventsWithStatus(seed, oneChangeEvents);
    expect(oneChange.missingPatchTarget).toBe(false);
    expect(oneChange.snapshot.threads[0]).toBe(a);
    expect(oneChange.snapshot.threads[1]).not.toBe(b);
    expect(oneChange.snapshot.threads[1]?.itemCount).toBe(5);
    expect(oneChange.snapshot.threads[2]).toBe(unchanged);
    expect(getShellArrayReplacementIndex(seed.threads, oneChange.snapshot.threads)).toBe(1);
    expectIndexedEquivalence(seed, oneChangeEvents, oneChange);

    const sameRowTwiceEvents: Array<ShellStreamEvent> = [
      patch(5, a.id, { title: "First" }),
      patch(6, a.id, { title: "Second" }),
    ];
    const sameRowTwice = applyShellStreamEventsWithStatus(seed, sameRowTwiceEvents);
    expect(sameRowTwice.snapshot.threads[0]?.title).toBe("Second");
    expect(sameRowTwice.snapshot.threads).not.toBe(seed.threads);
    expect(
      getShellArrayReplacementIndex(seed.threads, sameRowTwice.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(seed, sameRowTwiceEvents, sameRowTwice);

    const sameRowChangedThenNoopEvents: Array<ShellStreamEvent> = [
      patch(5, b.id, { title: "Changed" }),
      patch(6, b.id, { title: "Changed" }),
    ];
    const sameRowChangedThenNoop = applyShellStreamEventsWithStatus(
      seed,
      sameRowChangedThenNoopEvents,
    );
    expect(sameRowChangedThenNoop.missingPatchTarget).toBe(false);
    expect(sameRowChangedThenNoop.snapshot.threads[1]?.title).toBe("Changed");
    expect(sameRowChangedThenNoop.snapshot.threads[0]).toBe(a);
    expect(sameRowChangedThenNoop.snapshot.threads[2]).toBe(unchanged);
    expect(
      getShellArrayReplacementIndex(seed.threads, sameRowChangedThenNoop.snapshot.threads),
    ).toBe(1);
    expectIndexedEquivalence(seed, sameRowChangedThenNoopEvents, sameRowChangedThenNoop);

    const twoChangesEvents: Array<ShellStreamEvent> = [
      patch(5, a.id, { itemCount: 4 }),
      patch(6, b.id, { itemCount: 6 }),
    ];
    const twoChanges = applyShellStreamEventsWithStatus(seed, twoChangesEvents);
    expect(twoChanges.missingPatchTarget).toBe(false);
    expect(twoChanges.snapshot.threads[0]?.itemCount).toBe(4);
    expect(twoChanges.snapshot.threads[1]?.itemCount).toBe(6);
    expect(twoChanges.snapshot.threads[2]).toBe(unchanged);
    expect(
      getShellArrayReplacementIndex(seed.threads, twoChanges.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(seed, twoChangesEvents, twoChanges);

    const missingEvents: Array<ShellStreamEvent> = [
      patch(5, a.id, { title: "Applied before gap" }),
      patch(6, ThreadId.make("missing-thread"), { title: "Ghost" }),
      { kind: "cursor", sequence: 7 },
    ];
    const missing = applyShellStreamEventsWithStatus(seed, missingEvents);
    expect(missing.missingPatchTarget).toBe(true);
    expect(missing.snapshot.snapshotSequence).toBe(5);
    expect(missing.snapshot.threads[0]?.title).toBe("Applied before gap");
    expect(missing.snapshot.threads[1]).toBe(b);
    expect(getShellArrayReplacementIndex(seed.threads, missing.snapshot.threads)).toBe(0);
    expectIndexedEquivalence(seed, missingEvents, missing);
  });

  it("replays stale and missing active patch rows without advancing past a gap", () => {
    const seed = { ...v2ShellSnapshot, snapshotSequence: 10, threads: [a, b, unchanged] };
    const missingId = ThreadId.make("missing-thread");

    const allOldEvents: Array<ShellStreamEvent> = [
      patch(8, a.id, { title: "Old row" }),
      patch(9, missingId, { title: "Old missing row" }),
      { kind: "cursor", sequence: 10 },
    ];
    const allOld = applyShellStreamEventsWithStatus(seed, allOldEvents);
    expect(allOld.missingPatchTarget).toBe(false);
    expect(allOld.snapshot).toBe(seed);
    expectIndexedEquivalence(seed, allOldEvents, allOld);

    const cursorOnlyEvents: Array<ShellStreamEvent> = [
      patch(8, a.id, { title: "Old row" }),
      patch(9, missingId, { title: "Old missing row" }),
      { kind: "cursor", sequence: 11 },
    ];
    const cursorOnly = applyShellStreamEventsWithStatus(seed, cursorOnlyEvents);
    expect(cursorOnly.missingPatchTarget).toBe(false);
    expect(cursorOnly.snapshot.snapshotSequence).toBe(11);
    expect(cursorOnly.snapshot.threads).toBe(seed.threads);
    expect(cursorOnly.snapshot.projects).toBe(seed.projects);
    expect(cursorOnly.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(
      getShellArrayReplacementIndex(seed.threads, cursorOnly.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(seed, cursorOnlyEvents, cursorOnly);

    const pureCursorEvents: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 9 },
      { kind: "cursor", sequence: 11 },
      { kind: "cursor", sequence: 11 },
    ];
    const pureCursor = applyShellStreamEventsWithStatus(seed, pureCursorEvents);
    expect(pureCursor.missingPatchTarget).toBe(false);
    expect(pureCursor.snapshot.snapshotSequence).toBe(11);
    expect(pureCursor.snapshot.threads).toBe(seed.threads);
    expect(pureCursor.snapshot.threads.map((thread) => thread.id)).toEqual([
      a.id,
      b.id,
      unchanged.id,
    ]);
    expect(pureCursor.snapshot.projects).toBe(seed.projects);
    expect(pureCursor.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(
      getShellArrayReplacementIndex(seed.threads, pureCursor.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(seed, pureCursorEvents, pureCursor);

    const replayedEvents: Array<ShellStreamEvent> = [
      patch(9, a.id, { title: "Old row" }),
      patch(10, missingId, { title: "Old missing row" }),
      patch(11, b.id, { title: "Replayed", itemCount: 4 }),
      patch(12, missingId, { title: "New missing row" }),
      { kind: "cursor", sequence: 13 },
    ];
    const replayed = applyShellStreamEventsWithStatus(seed, replayedEvents);
    expect(replayed.missingPatchTarget).toBe(true);
    expect(replayed.snapshot.snapshotSequence).toBe(11);
    expect(replayed.snapshot.threads[0]).toBe(a);
    expect(replayed.snapshot.threads[1]?.title).toBe("Replayed");
    expect(replayed.snapshot.threads[1]?.itemCount).toBe(4);
    expect(replayed.snapshot.threads[2]).toBe(unchanged);
    expect(replayed.snapshot.projects).toBe(seed.projects);
    expect(replayed.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(getShellArrayReplacementIndex(seed.threads, replayed.snapshot.threads)).toBe(1);
    expectIndexedEquivalence(seed, replayedEvents, replayed);
  });

  it("falls back to the indexed batch path for more than four active patches", () => {
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      archivedThreads: [],
      threads: [a, b, unchanged, c],
    };
    const events: Array<ShellStreamEvent> = [
      patch(5, a.id, { title: "A" }),
      patch(5, a.id, { title: "Duplicate" }),
      patch(6, b.id, { title: "B" }),
      patch(7, unchanged.id, { title: "U" }),
      patch(8, c.id, { title: "C" }),
    ];
    const batched = applyShellStreamEventsWithStatus(seed, events);
    const sequential = events.reduce(applyShellStreamEvent, seed);
    expect(batched.missingPatchTarget).toBe(false);
    expect(batched.snapshot).toEqual(sequential);
    expect(batched.snapshot.snapshotSequence).toBe(8);
    expect(batched.snapshot.threads.map((thread) => thread.title)).toEqual(["A", "B", "U", "C"]);
    expect(batched.snapshot.projects).toBe(seed.projects);
    expect(batched.snapshot.archivedThreads).toBe(seed.archivedThreads);
    expect(getShellArrayReplacementIndex(seed.threads, batched.snapshot.threads)).toBeUndefined();
    expectIndexedEquivalence(seed, events, batched);

    const archivedSeed = { ...seed, archivedThreads: [archived] };
    const archivedEvents: Array<ShellStreamEvent> = [
      patch(5, a.id, { title: "A" }),
      patch(6, b.id, { title: b.title }),
    ];
    const archivedResult = applyShellStreamEventsWithStatus(archivedSeed, archivedEvents);
    expect(archivedResult.missingPatchTarget).toBe(false);
    expect(archivedResult.snapshot.threads.map((thread) => thread.title)).toEqual([
      "A",
      b.title,
      unchanged.title,
      c.title,
    ]);
    expect(archivedResult.snapshot.archivedThreads).toBe(archivedSeed.archivedThreads);
    expect(
      getShellArrayReplacementIndex(archivedSeed.threads, archivedResult.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(archivedSeed, archivedEvents, archivedResult);

    const mixedEvents: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 5 },
      patch(6, a.id, { title: "Mixed A" }),
      patch(7, b.id, { title: b.title }),
      { kind: "project.updated", sequence: 8, project: { ...v2Project, title: "Renamed" } },
    ];
    const mixedResult = applyShellStreamEventsWithStatus(seed, mixedEvents);
    expect(mixedResult.missingPatchTarget).toBe(false);
    expect(mixedResult.snapshot).toEqual(mixedEvents.reduce(applyShellStreamEvent, seed));
    expect(mixedResult.snapshot.snapshotSequence).toBe(8);
    expect(mixedResult.snapshot.projects[0]?.title).toBe("Renamed");
    expect(
      getShellArrayReplacementIndex(seed.threads, mixedResult.snapshot.threads),
    ).toBeUndefined();
    expectIndexedEquivalence(seed, mixedEvents, mixedResult);
  });

  it("matches the indexed batch path across randomized small, stale, missing, mixed, and cursor batches", () => {
    let state = 0x5eed1234;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: ReadonlyArray<T>): T => {
      const item = items[Math.floor(random() * items.length)];
      if (item === undefined) throw new Error("Cannot pick from an empty array");
      return item;
    };
    const otherProject = { ...v2Project, id: ProjectId.make("other-project") };
    const threadRows = [a, b, unchanged, c];
    const targetIds = [...threadRows.map((thread) => thread.id), ThreadId.make("missing-thread")];
    for (let trial = 0; trial < 5000; trial += 1) {
      const seedSequence = pick([0, 1, 4]);
      const threads = threadRows.slice(0, Math.floor(random() * (threadRows.length + 1)));
      const archivedThreads = random() < 0.2 ? [archived] : [];
      const seed: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: seedSequence,
        projects: [v2Project, otherProject],
        threads,
        archivedThreads,
      };
      const nextSequence = () => Math.max(0, seedSequence + Math.floor(random() * 6) - 1);
      const events: Array<ShellStreamEvent> = [];
      const activeShape = trial % 4 !== 0;
      const activePatchCount = activeShape
        ? Math.floor(random() * 5)
        : 1 + Math.floor(random() * 4);
      for (let index = 0; index < activePatchCount; index += 1) {
        if (random() < 0.35) events.push({ kind: "cursor", sequence: nextSequence() });
        const threadId = pick(targetIds);
        const existing = threads.find((thread) => thread.id === threadId);
        const fieldsChoice = Math.floor(random() * 3);
        const fields =
          fieldsChoice === 0
            ? { title: `Patched ${threadId}` }
            : fieldsChoice === 1
              ? { itemCount: (existing?.itemCount ?? 0) + 1 }
              : { title: existing?.title ?? "Thread" };
        events.push(patch(nextSequence(), threadId, fields));
      }
      if (events.length === 0) events.push({ kind: "cursor", sequence: nextSequence() });
      if (activeShape) {
        if (random() < 0.3) events.push({ kind: "cursor", sequence: nextSequence() });
      } else {
        const mixed = Math.floor(random() * 6);
        if (mixed === 0) {
          events.push({
            kind: "thread.patched",
            sequence: nextSequence(),
            location: "archive",
            threadId: pick(targetIds),
            patch: { title: "Archive patch" },
          });
        } else if (mixed === 1) {
          events.push(update(nextSequence(), { ...pick(threadRows), title: "Updated" }));
        } else if (mixed === 2) {
          events.push(remove(nextSequence(), pick(threadRows)));
        } else if (mixed === 3) {
          events.push({
            kind: "project.updated",
            sequence: nextSequence(),
            project: { ...v2Project, title: "Updated project" },
          });
        } else if (mixed === 4) {
          events.push({
            kind: "project.removed",
            sequence: nextSequence(),
            projectId: pick([v2Project.id, otherProject.id]),
          });
        } else {
          events.push(update(nextSequence(), { ...added }, "archive"));
        }
      }
      const batched = applyShellStreamEventsWithStatus(seed, events);
      expectIndexedEquivalence(seed, events, batched);
      const sequential = events.reduce(applyShellStreamEvent, seed);
      if (!batched.missingPatchTarget) {
        expect(batched.snapshot).toEqual(sequential);
      }
      const replacementIndex = getShellArrayReplacementIndex(
        seed.threads,
        batched.snapshot.threads,
      );
      if (replacementIndex !== undefined) {
        expect(batched.snapshot.threads).toHaveLength(seed.threads.length);
        for (let index = 0; index < seed.threads.length; index += 1) {
          const before = seed.threads[index];
          const after = batched.snapshot.threads[index];
          if (index === replacementIndex) {
            expect(after).not.toBe(before);
            expect(after?.id).toBe(before?.id);
          } else {
            expect(after).toBe(before);
          }
        }
      }
      const activePatches = events.filter(
        (event) => event.kind === "thread.patched" && event.location === "active",
      );
      const allCursorOrActivePatch = events.every(
        (event) =>
          event.kind === "cursor" ||
          (event.kind === "thread.patched" && event.location === "active"),
      );
      if (
        !batched.missingPatchTarget &&
        archivedThreads.length === 0 &&
        allCursorOrActivePatch &&
        activePatches.length <= 4
      ) {
        expect(replacementIndex).toBe(
          getShellArrayReplacementIndex(seed.threads, sequential.threads),
        );
      }
    }
  });
});

describe("decodeShellSnapshotDeferringPullRequests with compact wire", () => {
  const encodeHttp = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
  const decodeHttp = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 99,
    url: "https://github.com/pingdotgg/t3code/pull/99",
    source: "agent",
    linkedAt: "2026-06-20T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };

  it.live(
    "preserves absent pullRequests separately from [] so reuseUnchangedThreadShells retains prior links",
    () =>
      Effect.gen(function* () {
        const plainId = ThreadId.make("thread-plain");
        const omittedId = ThreadId.make("thread-omitted");
        const { pullRequests: _omittedLinks, ...omittedThread } = {
          ...v2ThreadShell,
          id: omittedId,
          lineage: { ...v2ThreadShell.lineage, rootThreadId: omittedId },
        };
        const snapshot: OrchestrationV2ShellHttpSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 12,
          threads: [
            { ...v2ThreadShell, pullRequests: [link] },
            {
              ...v2ThreadShell,
              id: plainId,
              lineage: { ...v2ThreadShell.lineage, rootThreadId: plainId },
              pullRequests: [],
            },
            omittedThread,
          ],
        };
        const wire = JSON.parse(
          JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
        );

        const decoded: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(wire);
        expect(decoded.threads[0]?.id).toBe(v2ThreadShell.id);
        expect(decoded.threads[0]?.pullRequests).toBeUndefined();
        expect(decoded.threads[1]?.id).toBe(plainId);
        expect(decoded.threads[1]?.pullRequests).toBeUndefined();
        expect(decoded.threads[2]?.id).toBe(omittedId);
        expect(decoded.threads[2]?.pullRequests).toBeUndefined();
        expect(decoded.loadPullRequests).toBeDefined();

        const previousSnapshot = decodeHttp(
          JSON.parse(
            JSON.stringify(
              encodeHttp({
                ...v2ShellSnapshot,
                snapshotSequence: 11,
                threads: [{ ...v2ThreadShell, pullRequests: [link] }],
                compactShell: true,
                idTable: true,
              }),
            ),
          ),
        );
        const previousLinked = previousSnapshot.threads[0]!;
        const reusedDeferred = reuseUnchangedThreadShells(previousSnapshot, decoded);
        expect(reusedDeferred.threads[0]).toBe(previousLinked);
        expect(reusedDeferred.threads[0]?.pullRequests).toEqual([link]);

        const filled = yield* decoded.loadPullRequests!;
        expect(filled.get(v2ThreadShell.id)).toEqual([link]);
        expect(filled.get(plainId)).toEqual([]);
        expect(filled.has(omittedId)).toBe(false);

        const { pullRequests: _stripped, ...withoutPullRequests } = v2ThreadShell;
        const omittedWire = JSON.parse(
          JSON.stringify(
            encodeHttp({
              ...v2ShellSnapshot,
              snapshotSequence: 13,
              threads: [withoutPullRequests],
              compactShell: true,
              idTable: true,
            }),
          ),
        );
        const decodedOmitted: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(omittedWire);
        expect(decodedOmitted.loadPullRequests).toBeUndefined();
        expect(decodedOmitted.threads[0]?.pullRequests).toBeUndefined();
        const reusedOmitted = reuseUnchangedThreadShells(previousSnapshot, decodedOmitted);
        expect(reusedOmitted.threads[0]).toBe(previousLinked);

        const explicitEmptyWire = JSON.parse(
          JSON.stringify(
            encodeHttp({
              ...v2ShellSnapshot,
              snapshotSequence: 14,
              threads: [{ ...v2ThreadShell, pullRequests: [] }],
              compactShell: true,
              idTable: true,
            }),
          ),
        );
        const decodedExplicitEmpty = decodeHttp(explicitEmptyWire);
        expect(decodedExplicitEmpty.threads[0]?.pullRequests).toEqual([]);
        const replacedWithEmpty = reuseUnchangedThreadShells(
          previousSnapshot,
          decodedExplicitEmpty,
        );
        expect(replacedWithEmpty.threads[0]).not.toBe(previousLinked);
        expect(replacedWithEmpty.threads[0]?.pullRequests).toEqual([]);
      }),
  );

  it("indexes batched thread updates in O(N) and ignores unknown future event kinds", () => {
    let rowVisits = 0;
    const makeCountingRow = (index: number, title?: string) => ({
      ...v2ThreadShell,
      ...(title === undefined ? {} : { title }),
      get id() {
        rowVisits += 1;
        return ThreadId.make(`thread-${index}`);
      },
    });
    const indexed = applyShellStreamEventsWithStatus(
      {
        ...v2ShellSnapshot,
        snapshotSequence: 1,
        threads: Array.from({ length: 50 }, (_, index) => makeCountingRow(index)),
      },
      Array.from({ length: 50 }, (_, index) => ({
        kind: "thread.updated" as const,
        sequence: 2 + index,
        location: "active" as const,
        thread: makeCountingRow(index, "Indexed"),
      })),
    );
    expect(indexed.snapshot.snapshotSequence).toBe(51);
    expect(rowVisits).toBeLessThanOrEqual(50 * 6);

    const withUnknown = applyShellStreamEventsWithStatus(indexed.snapshot, [
      { kind: "future.event", sequence: 99 } as never,
      {
        kind: "thread.removed",
        sequence: 52,
        location: "active",
        threadId: ThreadId.make("thread-0"),
      },
    ]);
    expect(withUnknown.missingPatchTarget).toBe(false);
    expect(withUnknown.snapshot.snapshotSequence).toBe(52);
  });
});
