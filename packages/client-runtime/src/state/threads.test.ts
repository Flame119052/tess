import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { createEnvironmentThreadStateAtoms, type EnvironmentThreadState } from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-resume-lru"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const SNAPSHOT_SEQUENCE = 7;

const projectionFor = (threadId: ThreadId): OrchestrationV2ThreadProjection => ({
  ...v2Projection,
  thread: { ...v2Projection.thread, id: threadId, title: `Thread ${threadId}` },
});
const snapshotFor = (threadId: ThreadId): OrchestrationV2ThreadDetailSnapshot => ({
  snapshotSequence: SNAPSHOT_SEQUENCE,
  projection: projectionFor(threadId),
});

const makeHarness = Effect.fn("ThreadResumeLru.makeHarness")(function* () {
  const subscriptions = yield* Queue.unbounded<{
    readonly threadId: ThreadId;
    readonly afterSequence: number | undefined;
    readonly events: Queue.Queue<OrchestrationV2ThreadStreamItem>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  let httpLoads = 0;
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly threadId: ThreadId;
      readonly afterSequence?: number;
    }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const closed = yield* Deferred.make<void>();
          yield* Effect.acquireRelease(Effect.void, () => Deferred.succeed(closed, undefined));
          yield* Queue.offer(subscriptions, {
            threadId: input.threadId,
            afterSequence: input.afterSequence,
            events,
            closed,
          });
          if (input.afterSequence === undefined) {
            yield* Queue.offer(events, { kind: "snapshot", ...snapshotFor(input.threadId) });
          }
          return Stream.fromQueue(events);
        }),
      ),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed({
      threadResumeCompletionMarker: true,
      threadSnapshotPagination: true,
    } as never),
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: TARGET.httpBaseUrl,
        socketUrl: TARGET.wsBaseUrl,
        httpAuthorization: null,
        target: TARGET,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map(),
    ),
    networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
    start: Effect.void,
    register: () => Effect.die("Unexpected environment registration"),
    assertKnownAddress: () => Effect.die("Unexpected address check"),
    reconcilePlatform: () => Effect.die("Unexpected environment reconciliation"),
    remove: () => Effect.die("Unexpected environment removal"),
    removeRoute: () => Effect.die("Unexpected route removal"),
    reorderRoutes: () => Effect.die("Unexpected route reorder"),
    followServerLabel: () => Effect.succeedNone,
    retryNow: () => Effect.void,
    setEnabled: () => Effect.die("Unexpected environment toggle"),
    setPinned: () => Effect.die("Unexpected environment pin"),
    setCompatibility: () => Effect.die("Unexpected compatibility update"),
    state: () => SubscriptionRef.get(supervisor.state),
    stateChanges: () => SubscriptionRef.changes(supervisor.state),
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  });
  const historyController = yield* Effect.service(
    ThreadHistoryController.ThreadHistoryController,
  ).pipe(Effect.provide(ThreadHistoryController.layer));
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(ThreadHistoryController.ThreadHistoryController, historyController),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.succeed(request as never)),
      ),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ThreadSnapshotLoader.ThreadSnapshotLoader,
        ThreadSnapshotLoader.ThreadSnapshotLoader.of({
          load: () =>
            Effect.sync(() => {
              httpLoads += 1;
              return { _tag: "unavailable" as const, cause: new Error("unexpected HTTP load") };
            }),
        }),
      ),
    ),
  );
  const rawAtoms = createEnvironmentThreadStateAtoms(runtime);
  const details = createEnvironmentThreadDetailAtoms(rawAtoms.stateAtom);
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make({ defaultIdleTTL: 60_000, timeoutResolution: 1 })),
    (value) => Effect.sync(() => value.dispose()),
  );
  return {
    registry,
    details,
    subscriptions,
    httpLoads: () => httpLoads,
  };
});

function observeState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

describe("thread resume snapshot LRU", () => {
  const openSettledThread = Effect.fn("ThreadResumeLru.openSettledThread")(function* (
    harness: Effect.Success<ReturnType<typeof makeHarness>>,
    threadId: ThreadId,
  ) {
    const atom = harness.details.stateAtom({ environmentId: TARGET.environmentId, threadId });
    const unmount = harness.registry.mount(atom);
    const subscription = yield* Queue.take(harness.subscriptions);
    expect(subscription.threadId).toBe(threadId);
    yield* Queue.offer(subscription.events, { kind: "synchronized" });
    yield* observeState(harness.registry, atom, (state) => state.status === "live");
    return { atom, subscription, unmount };
  });

  const closeThread = Effect.fn("ThreadResumeLru.closeThread")(function* (open: {
    readonly subscription: { readonly closed: Deferred.Deferred<void> };
    readonly unmount: () => void;
  }) {
    open.unmount();
    yield* Deferred.await(open.subscription.closed);
  });

  it.effect("evicts the oldest unmounted resume snapshot after sixteen retained threads", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const ids = Array.from({ length: 17 }, (_, index) => ThreadId.make(`lru-thread-${index}`));
      for (const threadId of ids) {
        const open = yield* openSettledThread(harness, threadId);
        expect(open.subscription.afterSequence).toBeUndefined();
        yield* closeThread(open);
      }

      const newest = yield* openSettledThread(harness, ids[16]!);
      expect(newest.subscription.afterSequence).toBe(SNAPSHOT_SEQUENCE);
      expect(Option.isSome(harness.registry.get(newest.atom).data)).toBe(true);
      yield* closeThread(newest);

      const oldest = yield* openSettledThread(harness, ids[0]!);
      expect(oldest.subscription.afterSequence).toBeUndefined();
      yield* closeThread(oldest);
      expect(harness.httpLoads()).toBe(0);
    }),
  );

  it.effect("never evicts a mounted thread while newer snapshots fill the retained pool", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const mountedId = ThreadId.make("lru-mounted-thread");
      const mounted = yield* openSettledThread(harness, mountedId);
      for (let index = 0; index < 17; index += 1) {
        const open = yield* openSettledThread(harness, ThreadId.make(`lru-other-${index}`));
        yield* closeThread(open);
      }

      yield* closeThread(mounted);
      const remounted = yield* openSettledThread(harness, mountedId);
      expect(remounted.subscription.afterSequence).toBe(SNAPSHOT_SEQUENCE);
      expect(Option.isSome(harness.registry.get(remounted.atom).data)).toBe(true);
      yield* closeThread(remounted);
      expect(harness.httpLoads()).toBe(0);
    }),
  );
});
