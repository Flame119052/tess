import {
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkClientPairingResult,
  RunId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import {
  connectLinkedEnvironment,
  followLinkedThread,
  LINKED_THREAD_RETRY_MS,
  resolveChildThreadOpen,
  type LinkedThreadView,
} from "./linkedThread.ts";
import { v2Now, v2Projection } from "./state/orchestrationV2TestFixtures.ts";

const snapshot = (
  snapshotSequence: number,
  historyCursor: string | null = null,
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection: v2Projection,
  historyCursor,
  hasMoreHistory: historyCursor !== null,
});

const retitled = (sequence: number, title: string): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.metadata-updated",
    threadId: v2Projection.thread.id,
    occurredAt: v2Now,
    payload: { ...v2Projection.thread, title },
  },
});

const failure = (reason: string) => ({ _tag: "PeerLinkThreadReadError", reason });
const titleOf = (view: LinkedThreadView) => view.thread.projection?.thread.title ?? null;

it.effect("keeps what it read while a linked environment is out of reach, and asks it again", () =>
  Effect.gen(function* () {
    const attempts = [
      Stream.make(snapshot(1), retitled(2, "Renamed")).pipe(
        Stream.concat(Stream.fail(failure("unreachable"))),
      ),
      Stream.make(snapshot(5)).pipe(Stream.concat(Stream.fail(failure("expired")))),
    ];
    let opened = 0;
    const views = yield* Queue.unbounded<LinkedThreadView>();
    const following = yield* followLinkedThread({
      items: Stream.suspend(() => attempts[opened++]!),
      historyPage: () => Effect.die("unused"),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.flip,
      Effect.forkChild,
    );

    expect(titleOf(yield* Queue.take(views))).toBe(v2Projection.thread.title);
    expect(titleOf(yield* Queue.take(views))).toBe("Renamed");
    // Out of reach: the thread stays as read, with the reason beside it.
    const waiting = yield* Queue.take(views);
    expect([titleOf(waiting), waiting.error]).toEqual(["Renamed", failure("unreachable")]);
    expect(opened).toBe(1);

    yield* TestClock.adjust(LINKED_THREAD_RETRY_MS);
    // It answers again: its snapshot replaces the thread and clears the reason.
    const back = yield* Queue.take(views);
    expect([titleOf(back), back.error, back.thread.sequence]).toEqual([
      v2Projection.thread.title,
      null,
      5,
    ]);
    // A link that expired cannot come back by waiting, so the stream ends with it.
    expect(yield* Fiber.join(following)).toEqual(failure("expired"));
    expect(opened).toBe(2);
  }),
);

it.effect("loads the turns before a snapshot's window once per request", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: Stream.make(snapshot(1, "cursor-1")).pipe(Stream.concat(Stream.never)),
      historyPage: (cursor) =>
        Effect.sync(() => {
          asked.push(cursor);
          return page;
        }),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    const shown = yield* Queue.take(views);
    expect(shown.thread.historyCursor).toBe("cursor-1");
    shown.loadEarlier();
    // A second tap while the page loads asks for nothing more.
    shown.loadEarlier();
    expect((yield* Queue.take(views)).history).toEqual({ loading: true, failed: false });
    const loaded = yield* Queue.take(views);
    expect([loaded.history.loading, loaded.thread.historyCursor]).toEqual([false, null]);
    // Nothing is left to load.
    loaded.loadEarlier();
    expect(asked).toEqual(["cursor-1"]);
  }).pipe(Effect.scoped),
);

it.effect("preserves older loaded messages across a same-sequence linked snapshot refresh", () =>
  Effect.gen(function* () {
    const olderMessage: OrchestrationV2ConversationMessage = {
      id: MessageId.make("msg-older"),
      threadId: v2Projection.thread.id,
      runId: RunId.make("run-older"),
      nodeId: null,
      role: "assistant",
      text: "Earlier reply",
      streaming: false,
      attachments: [],
      createdBy: "agent",
      creationSource: "provider",
      createdAt: v2Now,
      updatedAt: v2Now,
    };
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      messages: [olderMessage],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: Stream.fromQueue(items),
      historyPage: () => Effect.succeed(page),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const first = yield* Queue.take(views);
    first.loadEarlier();
    yield* Queue.take(views); // loading: true
    const loaded = yield* Queue.take(views);
    expect(loaded.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);

    // Same-sequence snapshot refresh merges previously loaded history including messages.
    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const refreshed = yield* Queue.take(views);
    expect(refreshed.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);
  }).pipe(Effect.scoped),
);

describe("connectLinkedEnvironment", () => {
  const lan = "http://192.168.1.20:3773";
  const tailnet = "https://vm.tail.ts.net";
  const target = {
    environmentId: EnvironmentId.make("environment-vm"),
    label: "VM",
    urls: [lan, tailnet],
  };
  const credential: PeerLinkClientPairingResult = {
    type: "credential",
    ...target,
    credential: "ONE-TIME",
    expiresAt: DateTime.makeUnsafe(0),
  };
  const unsupported: PeerLinkClientPairingResult = {
    type: "unsupported",
    reason: "link_access",
    ...target,
  };
  const connect = (
    pairing: PeerLinkClientPairingResult | null,
    reachable: ReadonlyArray<string> | ((host: string) => Promise<boolean>),
    paired = true,
  ) => {
    const pairs: Array<{ host: string; pairingCode: string }> = [];
    return connectLinkedEnvironment({
      label: "vm (saved name)",
      requestPairing: async () => pairing,
      reaches:
        typeof reachable === "function" ? reachable : async (host) => reachable.includes(host),
      pair: async (input) => {
        pairs.push(input);
        return paired;
      },
    }).then((outcome) => ({ outcome, pairs }));
  };

  it("redeems the pairing at the first address this device reaches", async () => {
    expect(await connect(credential, [tailnet])).toEqual({
      outcome: { type: "connected" },
      pairs: [{ host: tailnet, pairingCode: "ONE-TIME" }],
    });
    expect((await connect(credential, [tailnet, lan])).pairs[0]?.host).toBe(lan);
  });

  it("says the machine is out of reach, and spends nothing, when no address answers", async () => {
    expect(await connect(credential, [])).toEqual({
      outcome: { type: "unreachable", label: "VM" },
      pairs: [],
    });
  });

  it("leaves pairing to the user when the link cannot do it, with an address filled in", async () => {
    const manual = (host: string | null) => ({
      outcome: { type: "manual", label: "VM", host },
      pairs: [],
    });
    expect(await connect(unsupported, [tailnet])).toEqual(manual(tailnet));
    // An address the user can correct beats an empty field.
    expect(await connect(unsupported, [])).toEqual(manual(lan));
    expect(await connect({ ...unsupported, urls: [] }, [])).toEqual(manual(null));
    // The linking environment never answered, so only the client's own name is known.
    expect((await connect(null, [lan])).outcome).toEqual({
      type: "manual",
      label: "vm (saved name)",
      host: null,
    });
    // The one-time pairing was refused where it was redeemed.
    expect((await connect(credential, [lan], false)).outcome).toEqual({
      type: "manual",
      label: "VM",
      host: lan,
    });
  });
});

describe("resolveChildThreadOpen", () => {
  const here = EnvironmentId.make("env-here");
  const there = EnvironmentId.make("env-there");
  const parent = ThreadId.make("thread-parent");
  const child = ThreadId.make("thread-child");
  const base = {
    environmentId: there,
    viaEnvironmentId: here,
    own: undefined,
    linked: false,
    threadId: child,
    panelHost: { environmentId: here, threadId: parent },
    panelHostPoppedOut: false,
    preference: "panel" as const,
    intent: "primary" as const,
  };

  it("opens a local child beside its parent, and on the main screen when asked", () => {
    const local = { ...base, environmentId: here };
    expect(resolveChildThreadOpen(local)).toEqual({
      transport: "direct",
      place: "panel",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...local, intent: "alternate" as const })).toEqual({
      transport: "direct",
      place: "main",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...local, panelHost: null })).toEqual({
      transport: "direct",
      place: "main",
      panelAvailable: false,
    });
  });

  it("opens a directly connected remote child beside its parent through the link, not over it", () => {
    // Regression: connected to both environments, a click used to replace the parent window.
    const directLinked = {
      ...base,
      own: { connected: true },
      linked: true,
    };
    expect(resolveChildThreadOpen(directLinked)).toEqual({
      transport: "linked",
      place: "panel",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...directLinked, intent: "alternate" as const })).toEqual({
      transport: "direct",
      place: "main",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...directLinked, intent: "panel" as const })).toEqual({
      transport: "linked",
      place: "panel",
      panelAvailable: true,
    });
  });

  it("opens a directly connected remote child on the main screen when no link can read it into the panel", () => {
    const directOnly = { ...base, own: { connected: true } };
    expect(resolveChildThreadOpen(directOnly)).toEqual({
      transport: "direct",
      place: "main",
      panelAvailable: false,
    });
  });

  it("reads a linked-only remote child through the link, in the panel or on the main screen", () => {
    const linkedOnly = { ...base, linked: true };
    expect(resolveChildThreadOpen(linkedOnly)).toEqual({
      transport: "linked",
      place: "panel",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...linkedOnly, intent: "main" as const })).toEqual({
      transport: "linked",
      place: "main",
      panelAvailable: true,
    });
  });

  it("honors a main-screen preference and a popped-out or self panel host", () => {
    const linkedOnly = { ...base, linked: true };
    expect(resolveChildThreadOpen({ ...linkedOnly, preference: "main" as const })).toEqual({
      transport: "linked",
      place: "main",
      panelAvailable: true,
    });
    expect(resolveChildThreadOpen({ ...linkedOnly, panelHostPoppedOut: true })).toEqual({
      transport: "linked",
      place: "main",
      panelAvailable: false,
    });
    expect(
      resolveChildThreadOpen({
        ...linkedOnly,
        panelHost: { environmentId: here, threadId: child },
      }),
    ).toEqual({ transport: "linked", place: "main", panelAvailable: false });
  });
});
