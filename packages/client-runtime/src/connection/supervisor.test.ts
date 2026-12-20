import {
  EnvironmentId,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { presentConnectionState } from "./presentation.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
} satisfies ConnectionRoute;

const SSH_ENTRY: ConnectionCatalogEntry = {
  target: new SshConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId: "ssh-connection",
  }),
  profile: Option.none(),
  enabled: true,
};

const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};

const PROBE_CAPABLE_CONFIG = {
  environment: { capabilities: { connectionProbe: true } },
} as ServerConfig;

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

// After a mobile resume the second connect is the replacement. Failing it
// leaves the probe and the socket check to decide.
const failingReplacement = (attempt: number, target: ConnectionTarget) =>
  attempt === 2
    ? Effect.fail(transient("Replacement failed."))
    : Effect.succeed(preparedFor(target));

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function blocked(message = "Authentication required.") {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: message,
  });
}

function hostRefusal() {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: "The environment credential is invalid.",
    hop: "server",
  });
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly configEvents?: Stream.Stream<ServerConfigStreamEvent> | undefined;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly serverGetConfig?: (
    attempt: number,
  ) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly checkHost?: (prepared: PreparedConnection) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly preflight?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RoutePreflight>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: options?.serverGetConfig
          ? ({
              [WS_METHODS.serverGetConfig]: () => options.serverGetConfig!(attempt),
            } as unknown as WsRpcProtocolClient)
          : TEST_RPC_CLIENT,
        initialConfig:
          options?.initialConfig?.(attempt) ??
          Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: () =>
          options?.configEvents ??
          Stream.fromEffect(
            (options?.initialConfig?.(attempt) ?? Effect.never).pipe(Effect.orDie),
          ).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          ),
        ready: options?.ready?.(attempt) ?? Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: options?.inboundFrames ?? Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(attempt) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (count) => count + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );

    yield* reportProgress({ stage: "synchronizing", prepared });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
      connectRoute(route.target, reportProgress),
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        preflight: (_entry, route) =>
          options?.preflight?.(route) ??
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkRoute: (_entry, route) => options?.checkRoute?.(route) ?? checkRoute(route),
        checkHost: (prepared) =>
          options?.checkHost?.(prepared) ??
          Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.done(latest, exit);
      }
    }),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect("does not attempt a connection until it is desired", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);
    }),
  );

  it.effect("does not let the initial connect signal cancel the first attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      yield* supervisor.connect;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("connects to the primary environment while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled).toMatchObject({
        phase: "connected",
        network: "unknown",
        attempt: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect(
    "keeps a primary attempt through an offline report and restarts it when the network returns",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(PREPARED_CONNECTION),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* Deferred.await(started);
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* harness.setNetworkStatus("online");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("backs off a device nobody approved once its request has expired", () =>
    Effect.gen(function* () {
      const pending = new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      });
      const harness = yield* makeHarness({ prepare: () => Effect.fail(pending) });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const delays: number[] = [];
      for (let attempt = 1; attempt <= 156; attempt++) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        const delay = (waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
        delays.push(delay);
        yield* TestClock.adjust(delay);
      }
      // Ten minutes of 4 s checks, then backoff that never polls faster than that.
      expect(delays.slice(0, 150).every((delay) => delay === 4_000)).toBe(true);
      expect(delays.slice(150).every((delay) => delay >= 4_000)).toBe(true);
      expect(delays.at(-1)).toBeGreaterThanOrEqual(32_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not reuse a live session's generation when its attempt defects after going live",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
        });
        let logCalls = 0;
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              harness.dependencies,
              Logger.layer(
                [
                  // Logging the lost session's interruption throws, so the attempt itself defects.
                  Logger.make(() => {
                    logCalls += 1;
                    if (logCalls === 1) throw new Error("Logger defect.");
                  }),
                ],
                { mergeWithExisting: false },
              ),
            ),
          ),
        );

        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* TestClock.adjust("2 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.closeLatestSession(Exit.interrupt());
        const backoff = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        expect(backoff).toMatchObject({ generation: 1, lastFailure: null });

        yield* TestClock.adjust("4 seconds");
        const replaced = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected",
        );
        expect(replaced.generation).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("explicit retry interrupts the current backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("an explicit retry resets the ladder and opens a fresh connection", () =>
    Effect.gen(function* () {
      const reachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        prepare: () =>
          Ref.get(reachable).pipe(
            Effect.flatMap((reachable) =>
              reachable ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient()),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // Climb to the third rung, where a kept ladder would wait sixteen seconds next.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        if (attempt < 3) {
          yield* TestClock.adjust((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis));
        }
      }

      yield* supervisor.retryNow;
      // The fresh attempt is the first rung again, not the fourth: it waits
      // two seconds, and its state starts counting attempts from one.
      const retried = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect((retried.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBe(2_000);
      expect(yield* Ref.get(harness.prepareCount)).toBe(4);

      // The fresh connection reaches the host once it is back.
      yield* Ref.set(reachable, true);
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(5);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries a remote that comes back before the capped backoff ends", () =>
    Effect.gen(function* () {
      const reachable = yield* Ref.make(false);
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        // A host that is off answers nothing; once it is back, its descriptor does.
        checkRoute: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.andThen(
              Ref.get(reachable).pipe(
                Effect.map((reachable): ConnectionDriver.RouteCheck =>
                  reachable ? "answered" : "silent",
                ),
              ),
            ),
          ),
        prepare: () =>
          Ref.get(reachable).pipe(
            Effect.flatMap((reachable) =>
              reachable ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient()),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // Climb the ladder to its five-minute rung, as an outage of several minutes does.
      let delay = 0;
      for (let attempt = 1; attempt <= 9; attempt += 1) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        delay = (waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
        if (attempt < 9) yield* TestClock.adjust(delay);
      }
      expect(delay).toBe(300_000);
      expect(yield* Ref.get(harness.prepareCount)).toBe(9);

      // Nothing answers, so the wait is not cut short and nothing is attempted.
      // At this rung the probe interval has grown with the ladder (300 s / 8,
      // about 37 s), so ten seconds in it has not asked yet.
      yield* Ref.set(probeCount, 0);
      yield* TestClock.adjust("10 seconds");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "backoff",
        attempt: 9,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(9);
      expect(yield* Ref.get(probeCount)).toBe(0);

      // The host comes back with no focus, network, or socket event to say so.
      yield* Ref.set(reachable, true);
      yield* TestClock.adjust("30 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(10);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a window focus retries a backing-off remote at once", () =>
    Effect.gen(function* () {
      const reachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        prepare: () =>
          Ref.get(reachable).pipe(
            Effect.flatMap((reachable) =>
              reachable ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient()),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* Ref.set(reachable, true);
      yield* harness.wake("application-focused");
      // The first rung is two seconds away; a focus must not wait for it.
      yield* TestClock.adjust("500 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a probe answer ends the wait without resetting the retry ladder", () =>
    Effect.gen(function* () {
      const descriptorAnswers = yield* Ref.make(false);
      const harness = yield* makeHarness({
        // The descriptor answers while the RPC connect keeps failing, as a
        // host still booting or a proxy still down would present.
        checkRoute: () =>
          Ref.get(descriptorAnswers).pipe(
            Effect.map((answers): ConnectionDriver.RouteCheck => (answers ? "answered" : "silent")),
          ),
        prepare: () => Effect.fail(transient()),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // Climb to the fourth rung (a sixteen-second wait) with nothing answering.
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        if (attempt < 4) {
          yield* TestClock.adjust((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis));
        }
      }
      expect(yield* Ref.get(harness.prepareCount)).toBe(4);

      // The descriptor starts answering. The probe must cut the sixteen-second
      // wait short (its interval here is five seconds), but the failed attempt
      // it leads to stays on the ladder: attempt five, a thirty-two-second wait.
      yield* Ref.set(descriptorAnswers, true);
      yield* TestClock.adjust("6 seconds");
      const waiting = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt !== 4,
      );
      expect(waiting.attempt).toBe(5);
      expect((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBeGreaterThanOrEqual(
        31_000,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(5);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a window focus does not retry a blocked host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* harness.wake("application-focused");
      yield* TestClock.adjust("10 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("blocked");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a window focus does not retry while offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        networkStatus: "offline",
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      yield* harness.wake("application-focused");
      yield* TestClock.adjust("10 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      yield* harness.setNetworkStatus("online");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a disconnect during the probe wait stops probing", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.as<ConnectionDriver.RouteCheck>("silent"),
          ),
        prepare: () => Effect.fail(transient()),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // Climb to the third rung, whose eight-second wait the five-second probe asks during.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        if (attempt < 3) {
          yield* TestClock.adjust((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis));
        }
      }
      yield* TestClock.adjust("5 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("backoff");

      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");
      const probesAtDisconnect = yield* Ref.get(probeCount);
      expect(probesAtDisconnect).toBeGreaterThanOrEqual(1);

      yield* TestClock.adjust("5 minutes");
      expect(yield* Ref.get(probeCount)).toBe(probesAtDisconnect);
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a network change during failed setup shortens one wait and preserves backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.sleep("100 millis").pipe(Effect.andThen(Effect.fail(transient()))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // The harness draws the maximum jitter. Even repeated wakes during setup
      // must leave the third failure on its original rung.
      for (const [index, delay] of [2_000, 2_000, 8_000].entries()) {
        if (index > 0) yield* harness.wake("network-changed");
        yield* TestClock.adjust("100 millis");
        const state = yield* SubscriptionRef.get(supervisor.state);
        expect(state).toMatchObject({
          phase: "backoff",
          attempt: index + 1,
          retryAt: (yield* Clock.currentTimeMillis) + delay,
        });
        yield* TestClock.adjust(delay);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([{ label: "fails", cause: Cause.fail(blocked()) }])(
    "keeps a blocked host that $label idle until an external signal requests another attempt",
    ({ cause }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
          Effect.provide(harness.dependencies),
        );
        const connects = yield* Ref.make(0);
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          // The driver keeps only the typed error of a failed route, so the cause is mixed here.
          Effect.provideService(ConnectionDriver.ConnectionDriver, {
            ...driver,
            connect: (entry, reportProgress) =>
              Ref.updateAndGet(connects, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1 ? Effect.failCause(cause) : driver.connect(entry, reportProgress),
                ),
              ),
          }),
          Effect.provide(harness.dependencies),
        );

        const failed = yield* awaitState(supervisor.state, (state) => state.lastFailure !== null);
        expect(failed).toMatchObject({
          phase: "blocked",
          lastFailure: { _tag: "ConnectionBlockedError", detail: "Authentication required." },
        });
        yield* TestClock.adjust("1 hour");
        expect(yield* Ref.get(connects)).toBe(1);

        yield* supervisor.retryNow;
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(connects)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries a blocked connection when platform credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* harness.wake("credentials-changed");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("does not let platform wakeups reset an in-flight attempt", () =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      yield* Effect.all(
        [
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      const retrying = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a slow SSH preparation failure instead of the setup timeout", () =>
    Effect.gen(function* () {
      const preparationFailure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail:
          "Could not prepare the SSH environment: curl: (28) Operation timed out after 240003 milliseconds",
      });
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.sleep("4 minutes").pipe(Effect.andThen(Effect.fail(preparationFailure))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      const firstFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff",
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 minutes");

      expect(yield* Fiber.join(firstFailure)).toMatchObject({
        attempt: 1,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "remote-unavailable",
          message: preparationFailure.message,
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("times out an SSH route that stops answering after a slow preparation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.sleep("4 minutes").pipe(Effect.as(PREPARED_CONNECTION)),
        ready: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      yield* TestClock.adjust("4 minutes");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "synchronizing",
      );
      const firstFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff",
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("90 seconds");

      expect(yield* Fiber.join(firstFailure)).toMatchObject({
        attempt: 1,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("treats an involuntary session close as transient and reconnects", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);

      yield* TestClock.adjust("250 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(Option.isSome(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("publishes each step of a reconnect once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      const states = yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.takeUntil((state) => state.phase === "connected" && state.generation === 2),
        Stream.map((state) => [state.phase, state.stage]),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      // Ends at the lease the disconnect below clears, which every version publishes.
      let cleared = 0;
      const leases = yield* SubscriptionRef.changes(supervisor.prepared).pipe(
        Stream.takeUntil((prepared) => Option.isNone(prepared) && ++cleared === 2),
        Stream.map(Option.isSome),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      yield* harness.closeLatestSession();
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(states)).toEqual([
        ["connected", null],
        ["backoff", null],
        ["connecting", "preparing"],
        ["connecting", "opening"],
        ["connecting", "synchronizing"],
        ["connected", null],
      ]);

      yield* supervisor.disconnect;
      expect(yield* Fiber.join(leases)).toEqual([true, false, true, false]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not report a session lost while suspended as a failed connection", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // The OS killed the socket while the app was suspended; its close arrives
      // before the app reports it is active again.
      yield* harness.closeLatestSession();
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(presentConnectionState(waiting)).toEqual({
        phase: "reconnecting",
        error: null,
        traceId: null,
      });

      yield* harness.wake("application-active");
      const replacing = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      expect(presentConnectionState(replacing).error).toBeNull();

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("probes the active session without reconnecting on application activation", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const probeCalled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(probeCalled, undefined)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probeCalled);

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("keeps a live mobile session after a long background resume", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("5 seconds");

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      // Thread lists wait for this answer before they count the socket as current.
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
        confirmedResumes: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const makeSilentSocketHarness = (options?: {
    readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
    readonly checkHost?: (check: number) => ConnectionDriver.RouteCheck;
    readonly awaitingReply?: (attempt: number) => boolean;
    readonly replacement?: "fails";
  }) =>
    Effect.gen(function* () {
      const hostChecks = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeHarness({
        prepare:
          options?.replacement === "fails"
            ? failingReplacement
            : (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: options?.probe ?? ((attempt) => (attempt === 1 ? Effect.never : Effect.void)),
        // The first socket is the silent one, so what was sent on it stays unanswered.
        awaitingReply: (attempt) =>
          Effect.succeed(options?.awaitingReply?.(attempt) ?? attempt === 1),
        checkHost: (prepared) =>
          Ref.updateAndGet(hostChecks, (checks) => [...checks, prepared.target._tag]).pipe(
            Effect.map((checks) => options?.checkHost?.(checks.length) ?? "answered"),
          ),
      });
      return { ...harness, hostChecks };
    });

  it.effect.each(["application-active-probe"] as const)(
    "replaces a LAN socket that stays silent while its host answers afresh (%s)",
    (wakeup) =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness({ replacement: "fails" });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("499 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        // The replacement's own check, then the socket check's.
        expect(yield* Ref.get(harness.hostChecks)).toEqual([
          "BearerConnectionTarget",
          "BearerConnectionTarget",
        ]);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a resume replaces a dead socket without waiting for its probe to time out", () =>
    Effect.gen(function* () {
      // The socket check gives a remote socket 2.5 seconds, and its probe 15.
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const phases = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.runForEach((state) => Ref.update(phases, (seen) => [...seen, state.phase])),
        Effect.forkScoped,
      );
      const sessions = yield* Ref.make(0);
      yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.runForEach((session) =>
          Option.isNone(session) ? Ref.update(sessions, (gaps) => gaps + 1) : Effect.void,
        ),
        Effect.forkScoped,
      );

      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("149 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      // The session on screen never read as disconnected.
      expect(new Set(yield* Ref.get(phases))).toEqual(new Set(["connected"]));
      expect(yield* Ref.get(sessions)).toBe(0);
      yield* TestClock.adjust("1 millis");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a live socket that answers before its replacement connects", () =>
    Effect.gen(function* () {
      const finishClose = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.sleep("300 millis") : Effect.void),
        ready: (attempt) => (attempt === 1 ? Effect.void : Effect.sleep("1 second")),
        // Interrupting the config subscription can wait a second for the socket to open.
        release: (attempt) => (attempt === 2 ? Deferred.await(finishClose) : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("300 millis");

      const resumed = yield* SubscriptionRef.get(supervisor.state);
      yield* Deferred.succeed(finishClose, undefined);
      expect(resumed).toMatchObject({ generation: 1, confirmedResumes: 1 });
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a remote socket only after 2.5 seconds of silence", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({ replacement: "fails" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("2499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.hostChecks)).toEqual([
        "PrimaryConnectionTarget",
        "PrimaryConnectionTarget",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A socket stalls in the foreground (no wakeup, retry or network
  // change) while its host keeps answering fresh requests.
  it.effect(
    "replaces a tailnet socket that goes silent while connected, before the ping timeout",
    () =>
      Effect.gen(function* () {
        const tailnetTarget = new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet",
        });
        const entry: ConnectionCatalogEntry = {
          target: tailnetTarget,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: tailnetTarget.connectionId,
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "http://100.100.1.2:3773/",
              wsBaseUrl: "ws://100.100.1.2:3773/",
              network: "tailscale",
            }),
          ),
          enabled: true,
        };
        const harness = yield* makeSilentSocketHarness();
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Well under PING_TIMEOUT (60 s), which is all that catches it otherwise.
        yield* TestClock.adjust("10 seconds");

        expect(yield* Ref.get(harness.hostChecks)).toContain("BearerConnectionTarget");
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a silent socket even while the network reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks the primary environment's socket when the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const target = new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...TARGET_ENTRY, target },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks the host again when one check goes unanswered", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({
        replacement: "fails",
        // The replacement makes checks 1, 2 and 4, and the socket check 3 and 5.
        checkHost: (check) => (check <= 4 ? "silent" : "answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("1499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.hostChecks)).toHaveLength(5);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("leaves a web or desktop foreground probe to its own deadline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({
        probe: (attempt) => (attempt === 1 ? Effect.sleep("4 seconds") : Effect.void),
        // The probe's late answer is a frame, so nothing stays unanswered.
        awaitingReply: () => false,
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("20 seconds");

      expect(yield* Ref.get(harness.hostChecks)).toEqual([]);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["application-active-probe"] as const)(
    "keeps waiting for the probe when a frame arrives during the host check (%s)",
    (wakeup) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: failingReplacement,
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("2 seconds") : Effect.void),
          inboundFrames: Ref.get(frames),
          checkHost: () => Ref.update(frames, (count) => count + 1).pipe(Effect.as("answered")),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces an unanswered long resume probe even while the network reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("1499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.lastFailure).toBeNull();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the session closes during a resume probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: (attempt) =>
          attempt === 1
            ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* Deferred.await(probeStarted);
      yield* harness.closeLatestSession();

      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the foreground liveness probe fails", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          attempt === 1 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      const reconnecting = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting",
      );
      expect(reconnecting.attempt).toBe(1);
      expect(reconnecting.lastFailure).toBeNull();
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a live session when the automatic follow-up to a slow foreground probe answers",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const probeStarted = yield* Queue.unbounded<number>();
        const harness = yield* makeHarness({
          probe: () =>
            Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
              Effect.tap((call) => Queue.offer(probeStarted, call)),
              Effect.flatMap((call) => (call === 1 ? Effect.never : Effect.void)),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.wake("application-active");
        expect(yield* Queue.take(probeStarted)).toBe(1);
        // A busy server misses the foreground probe deadline once while the
        // socket stays open; the supervisor asks again on its own.
        yield* TestClock.adjust("15 seconds");
        expect(yield* Queue.take(probeStarted)).toBe(2);
        yield* TestClock.adjust("30 seconds");

        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a session when the automatic follow-up probe also goes unanswered", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // One foreground event and no other signal: the follow-up's miss alone
      // replaces the session.
      yield* harness.wake("application-active");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(probeCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // The server's own event loop can stall for tens of seconds under machine load. A dead
  // loopback server closes its socket at once, so silence there only means busy.
  describe("a busy but alive host", () => {
    const loopbackEntry: ConnectionCatalogEntry = {
      ...TARGET_ENTRY,
      target: new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
    };
    const stalledHost = {
      probe: () => Effect.never,
      checkHost: (): ConnectionDriver.RouteCheck => "silent",
    };

    it.effect("keeps a loopback session whose foreground probe goes unanswered for minutes", () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness(stalledHost);
        const supervisor = yield* EnvironmentSupervisor.make(loopbackEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active");
        yield* TestClock.adjust("2 minutes");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("keeps a loopback session whose request goes unanswered for minutes", () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness(stalledHost);
        const supervisor = yield* EnvironmentSupervisor.make(loopbackEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* TestClock.adjust("2 minutes");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("gives a remote host a minute to answer a request before replacing its socket", () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness(stalledHost);
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* TestClock.adjust("55 seconds");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("10 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("still replaces a loopback session at once when the user asks to retry", () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness(stalledHost);
        const supervisor = yield* EnvironmentSupervisor.make(loopbackEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* supervisor.retryNow;
        yield* TestClock.adjust("3 seconds");

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it.effect("does not churn a healthy session when credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("does not lose an explicit disconnect among concurrent wakeup signals", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* Effect.all(
        [
          supervisor.disconnect,
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect("replaces a stalled session on return to the app after its wakeup stream died", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ probe: () => Effect.never });
      const returns = yield* SubscriptionRef.make(0);
      const subscriptions = yield* Ref.make(0);
      const dying = ConnectionWakeups.ConnectionWakeups.of({
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform wakeup stream died"))
                : SubscriptionRef.changes(returns).pipe(
                    Stream.drop(1),
                    Stream.map(() => "application-active" as const),
                  ),
            ),
          ),
        ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(ConnectionWakeups.ConnectionWakeups, dying),
        Effect.provide(harness.dependencies),
      );
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      // The user returns to the app; the session's probe never answers.
      yield* SubscriptionRef.update(returns, (count) => count + 1);
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const tailscaleTarget = new BearerConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId: "bearer:tailscale",
  });
  const tailscaleRoute: ConnectionRoute = {
    target: tailscaleTarget,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: tailscaleTarget.connectionId,
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: "https://host.tailnet.ts.net/",
        wsBaseUrl: "wss://host.tailnet.ts.net/",
      }),
    ),
  };
  const sshRoute: ConnectionRoute = {
    target: SSH_ENTRY.target,
    profile: Option.none(),
  };
  const multiRouteEntry: ConnectionCatalogEntry = {
    target: LAN_TARGET,
    profile: LAN_ROUTE.profile,
    alternateRoutes: [tailscaleRoute, sshRoute],
    enabled: true,
  };

  it.effect(
    "clears every recovered route from refusedRouteIds once preflight accepts sign-in",
    () =>
      Effect.gen(function* () {
        const refusedIds = yield* Ref.make(
          new Set<string>([LAN_TARGET.connectionId, tailscaleTarget.connectionId]),
        );
        const checkRoute = (route: ConnectionRoute) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
          );
        const prepare = (target: ConnectionTarget) =>
          Ref.get(refusedIds).pipe(
            Effect.flatMap((refused) =>
              refused.has(connectionRouteId(target))
                ? Effect.fail(hostRefusal())
                : Effect.succeed(preparedFor(target)),
            ),
          );
        const harness = yield* makeHarness({
          checkRoute,
          preflight: (route) =>
            Ref.get(refusedIds).pipe(
              Effect.map((refused): ConnectionDriver.RoutePreflight =>
                refused.has(connectionRouteId(route.target)) ? "refused" : "ready",
              ),
            ),
          prepare: (_attempt, target) => prepare(target),
        });
        const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const overSsh = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        expect(overSsh.refusedRouteIds).toEqual([
          LAN_TARGET.connectionId,
          tailscaleTarget.connectionId,
        ]);

        yield* Ref.set(refusedIds, new Set());
        yield* harness.wake("network-changed");
        const overLan = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(
          connectionRouteId(
            Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
          ),
        ).toBe(LAN_TARGET.connectionId);
        expect(overLan.refusedRouteIds).toEqual([]);
      }),
  );

  it.effect("keeps reporting a still-refused route after upgrading to another route", () =>
    Effect.gen(function* () {
      const tailscaleReachable = yield* Ref.make(false);
      const checkRoute = (route: ConnectionRoute) =>
        connectionRouteId(route.target) === tailscaleTarget.connectionId
          ? Ref.get(tailscaleReachable).pipe(
              Effect.map((reachable): ConnectionDriver.RouteCheck =>
                reachable ? "answered" : "silent",
              ),
            )
          : Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
            );
      const prepare = (target: ConnectionTarget) =>
        connectionRouteId(target) === LAN_TARGET.connectionId
          ? Effect.fail(hostRefusal())
          : Effect.succeed(preparedFor(target));
      const harness = yield* makeHarness({
        checkRoute,
        preflight: (route) =>
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check !== "answered"
                ? check
                : connectionRouteId(route.target) === LAN_TARGET.connectionId
                  ? "refused"
                  : "ready",
            ),
          ),
        prepare: (_attempt, target) => prepare(target),
      });
      const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([LAN_TARGET.connectionId]);

      yield* Ref.set(tailscaleReachable, true);
      yield* harness.wake("network-changed");
      const overTailscale = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(tailscaleTarget.connectionId);
      expect(overTailscale.refusedRouteIds).toEqual([LAN_TARGET.connectionId]);
    }),
  );

  it.effect(
    "clears a previously refused alternate route when an HTTP origin check proves it ready",
    () =>
      Effect.gen(function* () {
        const lanReachable = yield* Ref.make(false);
        const tailscaleRefuses = yield* Ref.make(true);
        const hostCheckCalls = yield* Ref.make(0);
        const originRechecked = yield* Deferred.make<void>();
        const checkRoute = (route: ConnectionRoute) =>
          connectionRouteId(route.target) === LAN_TARGET.connectionId
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable): ConnectionDriver.RouteCheck =>
                  reachable ? "answered" : "silent",
                ),
              )
            : Effect.succeed<ConnectionDriver.RouteCheck>(
                route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
              );
        const prepare = (target: ConnectionTarget) =>
          connectionRouteId(target) === tailscaleTarget.connectionId
            ? Ref.get(tailscaleRefuses).pipe(
                Effect.flatMap((refuses) =>
                  refuses ? Effect.fail(hostRefusal()) : Effect.succeed(preparedFor(target)),
                ),
              )
            : Effect.succeed(preparedFor(target));
        const harness = yield* makeHarness({
          checkRoute,
          preflight: (route) =>
            connectionRouteId(route.target) === tailscaleTarget.connectionId
              ? Ref.get(tailscaleRefuses).pipe(
                  Effect.map((refuses): ConnectionDriver.RoutePreflight =>
                    refuses ? "refused" : "ready",
                  ),
                )
              : checkRoute(route).pipe(
                  Effect.map((check): ConnectionDriver.RoutePreflight =>
                    check === "answered" ? "ready" : check,
                  ),
                ),
          checkHost: () =>
            Ref.updateAndGet(hostCheckCalls, (count) => count + 1).pipe(
              Effect.tap((count) =>
                count === 2 ? Deferred.succeed(originRechecked, undefined) : Effect.void,
              ),
              Effect.map((count): ConnectionDriver.RouteCheck =>
                count === 1 ? "silent" : "answered",
              ),
            ),
          prepare: (_attempt, target) => prepare(target),
        });
        const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const overSsh = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        expect(overSsh.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

        yield* Ref.set(lanReachable, true);
        yield* harness.wake("network-changed");
        const overLan = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(overLan.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

        yield* Ref.set(tailscaleRefuses, false);
        yield* supervisor.checkHttpOrigin ?? Effect.void;
        yield* Deferred.await(originRechecked);
        const cleared = yield* SubscriptionRef.get(supervisor.state);
        expect(cleared.generation).toBe(overLan.generation);
        expect(cleared.refusedRouteIds).toEqual([]);
      }),
  );

  it.effect("drops a removed route from refusedRouteIds while connected", () =>
    Effect.gen(function* () {
      const lanAndSshEntry: ConnectionCatalogEntry = {
        target: LAN_TARGET,
        profile: LAN_ROUTE.profile,
        alternateRoutes: [sshRoute],
        enabled: true,
      };
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
          ),
        prepare: (_attempt, target) =>
          connectionRouteId(target) === LAN_TARGET.connectionId
            ? Effect.fail(hostRefusal())
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(lanAndSshEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([LAN_TARGET.connectionId]);

      yield* supervisor.updateEntry?.(SSH_ENTRY) ?? Effect.void;
      const updated = yield* SubscriptionRef.get(supervisor.state);
      expect(updated.refusedRouteIds).toEqual([]);
    }),
  );

  it.effect("clears earlier route refusals after an explicit disconnect and reconnect", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const tailscaleRefuses = yield* Ref.make(true);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          connectionRouteId(route.target) === LAN_TARGET.connectionId
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable): ConnectionDriver.RouteCheck =>
                  reachable ? "answered" : "silent",
                ),
              )
            : Effect.succeed<ConnectionDriver.RouteCheck>(
                route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
              ),
        prepare: (_attempt, target) =>
          connectionRouteId(target) === tailscaleTarget.connectionId
            ? Ref.get(tailscaleRefuses).pipe(
                Effect.flatMap((refuses) =>
                  refuses ? Effect.fail(hostRefusal()) : Effect.succeed(preparedFor(target)),
                ),
              )
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      yield* Ref.set(lanReachable, true);
      yield* Ref.set(tailscaleRefuses, false);
      yield* supervisor.connect;
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(LAN_TARGET.connectionId);
      expect(reconnected.refusedRouteIds).toEqual([]);
    }),
  );

  it.effect("clears earlier route refusals after an explicit retry from backoff", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const tailscaleRefuses = yield* Ref.make(true);
      const sshReachable = yield* Ref.make(true);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          connectionRouteId(route.target) === LAN_TARGET.connectionId
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable): ConnectionDriver.RouteCheck =>
                  reachable ? "answered" : "silent",
                ),
              )
            : Effect.succeed<ConnectionDriver.RouteCheck>(
                route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
              ),
        prepare: (_attempt, target) => {
          if (connectionRouteId(target) === tailscaleTarget.connectionId) {
            return Ref.get(tailscaleRefuses).pipe(
              Effect.flatMap((refuses) =>
                refuses ? Effect.fail(hostRefusal()) : Effect.succeed(preparedFor(target)),
              ),
            );
          }
          if (connectionRouteId(target) === connectionRouteId(SSH_ENTRY.target)) {
            return Ref.get(sshReachable).pipe(
              Effect.flatMap((reachable) =>
                reachable ? Effect.succeed(preparedFor(target)) : Effect.fail(transient()),
              ),
            );
          }
          return Effect.succeed(preparedFor(target));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

      yield* Ref.set(sshReachable, false);
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");

      yield* Ref.set(lanReachable, true);
      yield* Ref.set(tailscaleRefuses, false);
      yield* supervisor.retryNow;
      const retried = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(LAN_TARGET.connectionId);
      expect(retried.refusedRouteIds).toEqual([]);
    }),
  );

  it.effect(
    "keeps a newer ready observation when an older refusal for the same route arrives late",
    () =>
      Effect.gen(function* () {
        const tailscalePreflights = yield* Ref.make(0);
        const olderHeld = yield* Deferred.make<void>();
        const releaseOlder = yield* Deferred.make<void>();
        const olderFinished = yield* Deferred.make<void>();
        const hostChecks = yield* Ref.make(0);
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              connectionRouteId(route.target) === LAN_TARGET.connectionId
                ? "silent"
                : connectionRouteId(route.target) === tailscaleTarget.connectionId
                  ? "answered"
                  : "unchecked",
            ),
          prepare: (_attempt, target) =>
            connectionRouteId(target) === tailscaleTarget.connectionId
              ? Effect.fail(hostRefusal())
              : Effect.succeed(preparedFor(target)),
          preflight: (route) => {
            const id = connectionRouteId(route.target);
            if (id === LAN_TARGET.connectionId) return Effect.succeed("silent");
            if (id !== tailscaleTarget.connectionId) return Effect.succeed("unchecked");
            return Ref.updateAndGet(tailscalePreflights, (count) => count + 1).pipe(
              Effect.flatMap((call): Effect.Effect<ConnectionDriver.RoutePreflight> => {
                if (call === 1) {
                  return Deferred.succeed(olderHeld, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseOlder)),
                    Effect.as("refused"),
                  );
                }
                if (call === 2) return Effect.succeed("ready");
                return Deferred.succeed(olderFinished, undefined).pipe(Effect.as("silent"));
              }),
            );
          },
          checkHost: () =>
            Ref.updateAndGet(hostChecks, (count) => count + 1).pipe(
              Effect.map((count): ConnectionDriver.RouteCheck =>
                count === 1 ? "silent" : "answered",
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const overSsh = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        expect(overSsh.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

        yield* harness.wake("network-changed");
        yield* Deferred.await(olderHeld);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
          refusedRouteIds: [tailscaleTarget.connectionId],
        });

        yield* supervisor.checkHttpOrigin ?? Effect.void;
        const recovered = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.refusedRouteIds.length === 0,
        );
        expect(recovered.generation).toBe(1);

        yield* Deferred.succeed(releaseOlder, undefined);
        yield* harness.wake("network-changed");
        yield* Deferred.await(olderFinished);

        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
          refusedRouteIds: [],
        });
      }),
  );

  it.effect("keeps a genuine current refusal visible on a later check", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            connectionRouteId(route.target) === connectionRouteId(SSH_ENTRY.target)
              ? "unchecked"
              : "silent",
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        preflight: (route) =>
          Effect.succeed<ConnectionDriver.RoutePreflight>(
            connectionRouteId(route.target) === tailscaleTarget.connectionId ? "refused" : "silent",
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([]);

      yield* harness.wake("network-changed");
      const refused = yield* awaitState(supervisor.state, (state) =>
        state.refusedRouteIds.includes(tailscaleTarget.connectionId),
      );
      expect(refused.generation).toBe(1);
      expect(refused.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);
    }),
  );

  it.effect("ignores a delayed refusal for a route that was removed and added again", () =>
    Effect.gen(function* () {
      const tailscalePreflights = yield* Ref.make(0);
      const olderHeld = yield* Deferred.make<void>();
      const releaseOlder = yield* Deferred.make<void>();
      const olderFinished = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            connectionRouteId(route.target) === LAN_TARGET.connectionId
              ? "silent"
              : connectionRouteId(route.target) === tailscaleTarget.connectionId
                ? "answered"
                : "unchecked",
          ),
        prepare: (_attempt, target) =>
          connectionRouteId(target) === tailscaleTarget.connectionId
            ? Effect.fail(hostRefusal())
            : Effect.succeed(preparedFor(target)),
        preflight: (route) => {
          const id = connectionRouteId(route.target);
          if (id === LAN_TARGET.connectionId) return Effect.succeed("silent");
          if (id !== tailscaleTarget.connectionId) return Effect.succeed("unchecked");
          return Ref.updateAndGet(tailscalePreflights, (count) => count + 1).pipe(
            Effect.flatMap((call): Effect.Effect<ConnectionDriver.RoutePreflight> => {
              if (call === 1) {
                return Deferred.succeed(olderHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseOlder)),
                  Effect.as("refused"),
                );
              }
              return Deferred.succeed(olderFinished, undefined).pipe(Effect.as("silent"));
            }),
          );
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(multiRouteEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overSsh = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(overSsh.refusedRouteIds).toEqual([tailscaleTarget.connectionId]);

      yield* harness.wake("network-changed");
      yield* Deferred.await(olderHeld);

      const withoutTailscale: ConnectionCatalogEntry = {
        target: LAN_TARGET,
        profile: LAN_ROUTE.profile,
        alternateRoutes: [sshRoute],
        enabled: true,
      };
      yield* supervisor.updateEntry?.(withoutTailscale) ?? Effect.void;
      expect((yield* SubscriptionRef.get(supervisor.state)).refusedRouteIds).toEqual([]);
      yield* supervisor.updateEntry?.(multiRouteEntry) ?? Effect.void;
      expect((yield* SubscriptionRef.get(supervisor.state)).refusedRouteIds).toEqual([]);

      yield* Deferred.succeed(releaseOlder, undefined);
      yield* harness.wake("network-changed");
      yield* Deferred.await(olderFinished);

      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
        refusedRouteIds: [],
      });
    }),
  );
});
