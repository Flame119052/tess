import {
  EnvironmentId,
  PeerLinkThreadReadError,
  WS_METHODS,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
  peerLinkHealth,
  planProviderSignInSync,
  type ProviderSignInSource,
} from "./peerLinks.ts";

// regression: #40544 earlier messages vanished when a linked thread's view opened again
it.effect(
  "keeps loaded messages when a linked thread retries and reopens on the same snapshot",
  () =>
    Effect.gen(function* () {
      const recent = v2MessageRow("Recent message", 2);
      const older = v2MessageRow("Earlier message", 1);
      const snapshot = (historyCursor: string): OrchestrationV2ThreadStreamItem => ({
        kind: "snapshot",
        snapshotSequence: 7,
        projection: { ...v2Projection, turnItems: [recent.item], visibleTurnItems: [recent] },
        historyCursor,
        hasMoreHistory: true,
      });
      const subscriptions = yield* Queue.unbounded<{
        items: Queue.Queue<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
        stopped: Deferred.Deferred<void>;
      }>();
      const requested: string[] = [];
      const client = {
        [WS_METHODS.peerLinksSubscribeThread]: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const items = yield* Queue.unbounded<
                OrchestrationV2ThreadStreamItem,
                PeerLinkThreadReadError
              >();
              const stopped = yield* Deferred.make<void>();
              yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
              yield* Queue.offer(subscriptions, { items, stopped });
              return Stream.fromQueue(items);
            }),
          ),
        [WS_METHODS.peerLinksThreadHistoryPage]: ({ cursor }: { cursor: string }) =>
          Effect.sync((): OrchestrationV2ThreadHistoryPage => {
            requested.push(cursor);
            return cursor === "before-recent"
              ? {
                  snapshotSequence: 7,
                  items: [older],
                  nextCursor: "before-earlier",
                  hasMoreHistory: true,
                }
              : { snapshotSequence: 7, items: [], nextCursor: null, hasMoreHistory: false };
          }),
      } as unknown as RpcSession["client"];
      const target = {
        environmentId: EnvironmentId.make("via"),
        input: { environmentId: EnvironmentId.make("linked"), threadId: v2ThreadId },
      };
      const supervisor = EnvironmentSupervisor.of({
        target: { environmentId: target.environmentId, label: "Via" },
        session: yield* SubscriptionRef.make(Option.some({ client })),
      } as unknown as EnvironmentSupervisor["Service"]);
      const environment = EnvironmentRegistry.of({
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as Pick<EnvironmentRegistry["Service"], "followStream"> as EnvironmentRegistry["Service"]);
      const links = createPeerLinkEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
      );
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (registry) => Effect.sync(() => registry.dispose()),
      );
      const views = yield* Queue.unbounded<LinkedThreadView>();
      const open = () =>
        registry.subscribe(links.threadView(target), (result) => {
          if (AsyncResult.isSuccess(result)) Queue.offerUnsafe(views, result.value);
        });
      const visibleMessages = (view: LinkedThreadView) =>
        view.thread.projection?.visibleTurnItems.map((row) => row.sourceItemId);

      const unmount = open();
      const first = yield* Queue.take(subscriptions);
      yield* Queue.offer(first.items, snapshot("before-recent"));
      (yield* Queue.take(views)).loadEarlier();
      yield* Queue.take(views); // Loading.
      expect(visibleMessages(yield* Queue.take(views))).toEqual([
        older.sourceItemId,
        recent.sourceItemId,
      ]);
      const unreachable = new PeerLinkThreadReadError({
        reason: "unreachable",
        label: "Linked",
        message: "The linked machine is temporarily unreachable.",
      });
      yield* Queue.fail(first.items, unreachable);
      expect((yield* Queue.take(views)).error).toBe(unreachable);

      registry.refresh(links.threadView(target));
      yield* TestClock.adjust(0);
      const retry = yield* Queue.poll(subscriptions);
      if (Option.isNone(retry)) throw new Error("Refresh did not start a new linked thread read");
      yield* Queue.offer(retry.value.items, snapshot("before-recent"));
      const recovered = yield* Queue.take(views).pipe(
        Effect.repeat({ until: (view) => view.error === null }),
      );
      expect(visibleMessages(recovered)).toEqual([older.sourceItemId, recent.sourceItemId]);

      unmount();
      yield* Deferred.await(retry.value.stopped);

      open();
      const reopened = yield* Queue.take(subscriptions);
      yield* Queue.offer(reopened.items, snapshot("before-recent"));
      const resumed = yield* Queue.take(views);
      expect(visibleMessages(resumed)).toEqual([older.sourceItemId, recent.sourceItemId]);
      // Paging goes on from where the closed view stopped, without reading the same page again.
      expect(resumed.thread.historyCursor).toBe("before-earlier");
      expect(requested).toEqual(["before-recent"]);

      // A snapshot of another window replaces the rows held for the old one.
      yield* Queue.offer(reopened.items, snapshot("new-window"));
      const refreshed = yield* Queue.take(views);
      expect(visibleMessages(refreshed)).toEqual([recent.sourceItemId]);
      expect(refreshed.thread.historyCursor).toBe("new-window");
    }).pipe(Effect.scoped),
);

const now = DateTime.makeUnsafe("2026-11-20T00:00:00.000Z");
const id = (value: string) => EnvironmentId.make(value);

const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example`],
  access: "full-access",
  status: "reachable",
  linkedAt: now,
  lastReachedAt: now,
  lastError: null,
  expiresAt: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
  ...overrides,
});

describe("peerLinkHealth", () => {
  it("reports a peer that answered too slowly as slow, not unreachable", () => {
    expect(peerLinkHealth(link("sleepy", { status: "unreachable", slow: true }), now).kind).toBe(
      "slow",
    );
    expect(peerLinkHealth(link("down", { status: "unreachable" }), now).kind).toBe("unreachable");
  });
});

describe("linkThroughRoutes", () => {
  it("offers only machines another environment reaches over a full-access link that answers", () => {
    const routes = linkThroughRoutes({
      sourceEnvironmentId: id("source"),
      hosts: [
        { environmentId: id("source"), links: [link("own")] },
        {
          environmentId: id("via"),
          links: [
            link("open"),
            link("source"),
            link("supervised", { access: "approval-required" }),
            link("down", { status: "unreachable" }),
            link("lapsed", { expiresAt: now }),
          ],
        },
        { environmentId: id("later"), links: [link("open")] },
      ],
      now,
    });
    expect([...routes.values()]).toEqual([
      {
        viaEnvironmentId: id("via"),
        environmentId: id("open"),
        label: "open",
        urls: ["https://open.example"],
      },
    ]);
  });
});

describe("planProviderSignInSync", () => {
  const machine = (
    name: string,
    homes: ReadonlyArray<string> | null = [name],
    overrides: Partial<{
      available: boolean;
      canManageProviders: boolean;
      providerSignInSource: ProviderSignInSource | null;
    }> = {},
  ) => ({
    environmentId: id(name),
    homeEnvironmentIds: homes?.map(id) ?? null,
    available: true,
    canManageProviders: true,
    ...overrides,
  });
  const plan = (...machines: Array<ReturnType<typeof machine>>) =>
    planProviderSignInSync({ targetEnvironmentId: id("target"), machines });

  it("uses legacy pull only when the destination explicitly has no homes and no home policy is active", () => {
    expect(plan(machine("target", []), machine("peer", []))).toEqual({ kind: "legacy-pull" });
    expect(plan(machine("target", []), machine("home"))).toEqual({ kind: "unavailable" });
  });

  it("requires a connected, known and authorized destination even on a hosted client", () => {
    for (const target of [
      machine("target", null),
      machine("target", ["home"], { available: false }),
      machine("target", ["home"], { canManageProviders: false }),
    ]) {
      expect(plan(target, machine("home"))).toEqual({ kind: "unavailable" });
    }
    expect(plan(machine("home"))).toEqual({ kind: "unavailable" });
  });

  it("follows the destination's order and skips unknown, unavailable or unapproved homes", () => {
    expect(
      plan(
        machine("unrelated"),
        machine("target", [
          "target",
          "offline",
          "denied",
          "home-b",
          "missing",
          "home-b",
          "home-c",
          "unknown",
          "worker",
          "old",
        ]),
        machine("offline", ["offline"], { available: false }),
        machine("denied", ["denied"], { canManageProviders: false }),
        machine("home-c"),
        machine("home-b"),
        machine("unknown", null),
        machine("worker", ["home-b"]),
        machine("old", []),
      ),
    ).toEqual({ kind: "home-push", candidates: [id("home-b"), id("home-c")] });
    expect(
      plan(
        machine("target", ["denied"]),
        machine("denied", ["denied"], { canManageProviders: false }),
      ),
    ).toEqual({ kind: "home-push", candidates: [] });
  });

  it("asks a backup home, in order, only when this client cannot reach the main home", () => {
    const source = {
      mode: "home" as const,
      environmentId: id("studio"),
      backups: [id("laptop"), id("spare")],
    };
    const target = machine("target", ["studio", "laptop", "spare"], {
      providerSignInSource: source,
    });
    expect(plan(target, machine("studio"), machine("laptop"), machine("spare"))).toEqual({
      kind: "home-push",
      candidates: [id("studio")],
      pinned: true,
    });
    expect(
      plan(target, machine("studio", ["studio"], { available: false }), machine("laptop")),
    ).toEqual({ kind: "home-push", candidates: [id("laptop")], pinned: true });
    expect(
      plan(target, machine("laptop", ["laptop"], { canManageProviders: false }), machine("spare")),
    ).toEqual({ kind: "home-push", candidates: [id("spare")], pinned: true });
    expect(plan(target, machine("studio", ["studio"], { available: false }))).toEqual({
      kind: "source-unavailable",
      environmentId: id("studio"),
      reason: "offline",
    });
  });

  it("keeps explicit linked mode on the legacy rules", () => {
    expect(
      plan(
        machine("target", [], { providerSignInSource: { mode: "linked" } }),
        machine("peer", []),
      ),
    ).toEqual({ kind: "legacy-pull" });
    expect(
      plan(
        machine("target", ["home-a"], { providerSignInSource: { mode: "linked" } }),
        machine("home-a"),
      ),
    ).toEqual({ kind: "home-push", candidates: [id("home-a")] });
  });

  it("sends nothing when the destination turns provider sign-in sync off", () => {
    const off = { mode: "off" as const };
    expect(
      plan(machine("target", ["home-a"], { providerSignInSource: off }), machine("home-a")),
    ).toEqual({ kind: "off" });
    expect(plan(machine("target", [], { providerSignInSource: off }), machine("peer", []))).toEqual(
      { kind: "off" },
    );
    expect(plan(machine("target", [], { available: false, providerSignInSource: off }))).toEqual({
      kind: "unavailable",
    });
  });

  it("uses only the pinned home when it is available and enrolled on both rosters", () => {
    expect(
      plan(
        machine("target", ["home-b", "home-a"], {
          providerSignInSource: { mode: "home", environmentId: id("home-a") },
        }),
        machine("home-a"),
        machine("home-b"),
      ),
    ).toEqual({ kind: "home-push", candidates: [id("home-a")], pinned: true });
  });

  it("reports a pinned source that is offline, unauthorized, missing or not enrolled without fallback", () => {
    const pinned = (name: string): ProviderSignInSource => ({
      mode: "home",
      environmentId: id(name),
    });
    const unavailable = (
      name: string,
      reason: "missing" | "offline" | "unauthorized" | "not-enrolled",
    ) =>
      ({
        kind: "source-unavailable",
        environmentId: id(name),
        reason,
      }) as const;

    expect(
      plan(
        machine("target", ["home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-a"),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "not-enrolled"));
    expect(
      plan(
        machine("target", ["home-a", "home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-a", []),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "not-enrolled"));
    expect(
      plan(
        machine("target", ["home-a", "home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-a", ["home-b"]),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "not-enrolled"));
    expect(
      plan(
        machine("target", ["home-a", "home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-a", ["home-a"], { available: false }),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "offline"));
    expect(
      plan(
        machine("target", ["home-a", "home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-a", ["home-a"], { canManageProviders: false }),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "unauthorized"));
    expect(
      plan(
        machine("target", ["home-a", "home-b"], { providerSignInSource: pinned("home-a") }),
        machine("home-b"),
      ),
    ).toEqual(unavailable("home-a", "missing"));
    expect(plan(machine("target", ["target"], { providerSignInSource: pinned("target") }))).toEqual(
      unavailable("target", "not-enrolled"),
    );
  });
});
