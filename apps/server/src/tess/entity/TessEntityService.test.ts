// oxlint-disable effecttsgo/node-builtin-import -- reads the store file's identity to count writes.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import {
  emptyTessEntityPortableState,
  TessEntityPortableSettings,
  type TessEntityHost,
  type TessEntityConnectorSecret,
  type TessEntityHeartbeat,
  type TessEntityPortableState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { readLocalTessEntityState } from "../entityStateFile.ts";
import * as TessEntityServiceModule from "./TessEntityService.ts";
import {
  TessEntityTransport,
  TessEntityTransportError,
  type TessEntityTransportShape,
} from "./TessEntityTransport.ts";

import { ServerActivation } from "../../serverActivation.ts";

const isTessEntityError = Schema.is(TessEntityServiceModule.TessEntityError);

const readyMachineSetup = {
  state: "ready" as const,
  approved: true,
  installed: true,
  versionCompatible: true,
  homeCreated: true,
  models: (
    [
      ["kokoro-onnx-compat", "tts", "Kokoro ONNX compatibility runtime"],
      ["bge-small-en-v1-5", "embedding", "BGE small English v1.5"],
      ["ms-marco-minilm-l-6-v2", "reranker", "MS MARCO MiniLM L6 v2"],
      ["tess-wake-word", "wake", "Tess wake word"],
    ] as const
  ).map(([modelId, role, label]) => ({
    modelId,
    role,
    label,
    installed: true,
    required: true,
    detail: null,
  })),
  ttsTiers: [
    {
      tierId: "local-low",
      label: "Low-RAM local",
      ready: true,
      activeModelId: "kokoro-onnx-compat",
      reasons: [],
    },
  ],
  steps: [],
  installPlan: [],
  detail: null,
  updatedAt: "1970-01-01T00:00:00.000Z",
};

const capabilities = {
  microphone: true,
  camera: true,
  screen: true,
  touchId: true,
  localModels: false,
  foregroundComputerControl: true,
  backgroundWorkspace: true,
  visibleBrowser: true,
  headlessBrowser: true,
  workers: true,
};

const host = (hostId: string): TessEntityHost => ({
  hostId,
  environmentId: null,
  kind: hostId === "vps" ? "vps" : hostId === "dell" ? "dell" : "imac",
  label: hostId,
  urls: [`memory://${hostId}`],
  capabilities,
  lastSeenAt: "1970-01-01T00:00:00.000Z",
  stateVersion: 0,
  reachable: true,
  machineSetup: readyMachineSetup,
});

const portable = (text: string): TessEntityPortableState => ({
  ...emptyTessEntityPortableState,
  conversations: [
    {
      sessionId: "default",
      messages: [
        { role: "user", content: text },
        { role: "assistant", content: `answer: ${text}` },
      ],
      updatedAt: "1970-01-01T00:00:00.000Z",
    },
  ],
});

const conversationText = (state: TessEntityPortableState) =>
  state.conversations[0]?.messages.map((message) => message.content).join("|") ?? "";

const conversationOccurrences = (state: TessEntityPortableState, text: string) =>
  state.conversations
    .flatMap((conversation) => conversation.messages)
    .filter((message) => message.content === text).length;

const decodePortableSettings = Schema.decodeUnknownSync(TessEntityPortableSettings);

interface MemoryProvider {
  readonly failCapture: Ref.Ref<boolean>;
  readonly captureCalls: Ref.Ref<number>;
  readonly layer: Layer.Layer<TessEntityServiceModule.TessEntityStateProvider>;
  readonly state: Ref.Ref<TessEntityPortableState>;
  readonly mode: Ref.Ref<"active" | "standby" | "quiesced">;
  readonly beforeQuiesce: Ref.Ref<Effect.Effect<void>>;
  readonly beforeActivate: Ref.Ref<Effect.Effect<void>>;
  readonly quiesceGate: Deferred.Deferred<void> | null;
  readonly connectorSecrets: Ref.Ref<ReadonlyArray<TessEntityConnectorSecret>>;
  readonly captureHook: Ref.Ref<
    ((call: number, state: TessEntityPortableState) => TessEntityPortableState) | null
  >;
  readonly failConflictWrites: Ref.Ref<"none" | "before" | "after">;
  readonly offlineMergeConflicts: Ref.Ref<
    ReadonlyArray<{
      readonly id: string;
      readonly at: string;
      readonly kind: "settings" | "kernelDatabase";
      readonly sizeBytes: number;
      readonly contentJson: string;
    }>
  >;
}

const makeMemoryProvider = (options?: {
  readonly holdQuiesce?: boolean;
  readonly failSecretImport?: boolean;
}) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyTessEntityPortableState);
    const failCapture = yield* Ref.make(false);
    const mode = yield* Ref.make<"active" | "standby" | "quiesced">("standby");
    const beforeActivate = yield* Ref.make(Effect.void);
    const beforeQuiesce = yield* Ref.make(Effect.void);
    const quiesceGate = options?.holdQuiesce === true ? yield* Deferred.make<void>() : null;
    const connectorSecrets = yield* Ref.make<ReadonlyArray<TessEntityConnectorSecret>>([]);
    const failConflictWrites = yield* Ref.make<"none" | "before" | "after">("none");
    const offlineMergeConflicts = yield* Ref.make<
      ReadonlyArray<{
        readonly id: string;
        readonly at: string;
        readonly kind: "settings" | "kernelDatabase";
        readonly sizeBytes: number;
        readonly contentJson: string;
      }>
    >([]);
    const captureHook = yield* Ref.make<
      ((call: number, state: TessEntityPortableState) => TessEntityPortableState) | null
    >(null);
    const captureCalls = yield* Ref.make(0);
    const layer = Layer.succeed(
      TessEntityServiceModule.TessEntityStateProvider,
      TessEntityServiceModule.TessEntityStateProvider.of({
        changeSignature: Ref.get(failCapture).pipe(
          Effect.flatMap((fail) =>
            fail
              ? Effect.fail(
                  new TessEntityServiceModule.TessEntityStateProviderError({
                    operation: "capture",
                    detail: "test capture failure",
                  }),
                )
              : Effect.map(Ref.get(state), (captured) => JSON.stringify(captured)),
          ),
        ),
        capture: Ref.get(failCapture).pipe(
          Effect.flatMap((fail) =>
            fail
              ? Effect.fail(
                  new TessEntityServiceModule.TessEntityStateProviderError({
                    operation: "capture",
                    detail: "test capture failure",
                  }),
                )
              : Ref.updateAndGet(captureCalls, (count) => count + 1).pipe(
                  Effect.flatMap((call) =>
                    Effect.zipWith(Ref.get(state), Ref.get(captureHook), (captured, hook) =>
                      hook === null ? captured : hook(call, captured),
                    ),
                  ),
                ),
          ),
        ),
        // Production restore is selective: fields absent from the snapshot are left alone,
        // so live settings and the kernel database survive a settings-stripped restore.
        restore: (next) =>
          Ref.update(state, (current) => {
            const settings = next.settings ?? current.settings;
            const kernelDatabase = next.kernelDatabase ?? current.kernelDatabase;
            return {
              ...next,
              ...(settings === undefined ? {} : { settings }),
              ...(kernelDatabase === undefined ? {} : { kernelDatabase }),
            };
          }),
        quiesce: Effect.gen(function* () {
          yield* yield* Ref.get(beforeQuiesce);
          if (quiesceGate !== null) yield* Deferred.await(quiesceGate);
          yield* Ref.set(mode, "quiesced");
        }),
        activate: Effect.gen(function* () {
          yield* yield* Ref.get(beforeActivate);
          yield* Ref.set(mode, "active");
        }),
        deactivate: Ref.set(mode, "standby"),
        exportConnectorSecrets: Ref.get(connectorSecrets),
        recordOfflineMergeConflict: (input) =>
          Effect.gen(function* () {
            const failure = yield* Ref.get(failConflictWrites);
            const injected = new TessEntityServiceModule.TessEntityStateProviderError({
              operation: "capture",
              detail: `injected conflict write failure (${failure})`,
            });
            if (failure === "before") return yield* injected;
            yield* Ref.update(offlineMergeConflicts, (records) => {
              const id = `${input.kind}:${input.contentJson.length}`;
              return records.some((record) => record.id === id)
                ? records
                : [
                    ...records,
                    {
                      id,
                      at: input.at,
                      kind: input.kind,
                      sizeBytes: input.contentJson.length,
                      contentJson: input.contentJson,
                    },
                  ].slice(-5);
            });
            // "after": the copy is durable but the process dies before the merge commits.
            if (failure === "after") return yield* injected;
          }),
        listOfflineMergeConflicts: Ref.get(offlineMergeConflicts).pipe(
          Effect.map((records) => records.map(({ contentJson: _drop, ...metadata }) => metadata)),
        ),
        readOfflineMergeConflict: (id) =>
          Effect.map(
            Ref.get(offlineMergeConflicts),
            (records) => records.find((record) => record.id === id)?.contentJson ?? null,
          ),
        importConnectorSecrets: (secrets) =>
          options?.failSecretImport === true
            ? Effect.fail(
                new TessEntityServiceModule.TessEntityStateProviderError({
                  operation: "restore",
                  detail: "test secret store rejection",
                }),
              )
            : Ref.set(connectorSecrets, secrets),
      }),
    );
    return {
      layer,
      state,
      mode,
      beforeActivate,
      beforeQuiesce,
      quiesceGate,
      connectorSecrets,
      failCapture,
      captureCalls,
      captureHook,
      offlineMergeConflicts,
      failConflictWrites,
    } satisfies MemoryProvider;
  });

interface Network {
  readonly services: Map<string, TessEntityServiceModule.TessEntityService["Service"]>;
  readonly blocked: Set<string>;
  readonly baseClock: Clock.Clock;
  injectHeartbeatProcessingMs?: number;
  advanceSenderClock?: (ms: number) => void;
  readonly lastHeartbeats?: Map<string, TessEntityHeartbeat>;
  afterSecretPrepare?: (
    hostId: string,
  ) => Effect.Effect<void, TessEntityServiceModule.TessEntityError>;
  countOfflineMerges?: () => void;
  authenticateHeartbeats?: boolean;
  /** Hosts that answer the heartbeat and refuse it, the way a peer without our device key does. */
  answeredRefusals?: Set<string>;
  beforeHeartbeat?: (targetHostId: string, senderHostId: string) => Effect.Effect<void>;
  afterLeaseVote?: (
    hostId: string,
    leaseOwnerId: string,
  ) => Effect.Effect<
    void,
    TessEntityServiceModule.TessEntityError | TessEntityServiceModule.TessEntityStateProviderError
  >;
}

const networkTransport = (network: Network): TessEntityTransportShape => {
  const call = <A>(
    target: TessEntityHost,
    operation: string,
    use: (
      service: TessEntityServiceModule.TessEntityService["Service"],
    ) => Effect.Effect<
      A,
      TessEntityServiceModule.TessEntityError | TessEntityServiceModule.TessEntityStateProviderError
    >,
  ): Effect.Effect<A, TessEntityTransportError> =>
    Effect.gen(function* () {
      const key = target.hostId;
      if (network.answeredRefusals?.has(key)) {
        return yield* new TessEntityTransportError({
          hostId: target.hostId,
          operation,
          detail: "peer_signature_required",
          answered: true,
        });
      }
      if (network.blocked.has(key) || !network.services.has(target.hostId)) {
        return yield* new TessEntityTransportError({
          hostId: target.hostId,
          operation,
          detail: "The in-memory network cannot reach the host.",
        });
      }
      const service = network.services.get(target.hostId);
      if (service === undefined) {
        return yield* new TessEntityTransportError({
          hostId: target.hostId,
          operation,
          detail: "The in-memory network cannot reach the host.",
        });
      }
      return yield* use(service).pipe(
        Effect.provideService(Clock.Clock, network.baseClock),
        Effect.mapError((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          const memberRequired =
            isTessEntityError(error) && error.detail === "peer_member_required";
          return new TessEntityTransportError({
            hostId: target.hostId,
            operation,
            detail,
            ...(memberRequired ? { answered: true } : {}),
          });
        }),
      );
    });
  return {
    heartbeat: (target, heartbeat) =>
      call(target, "heartbeat", (service) => {
        network.lastHeartbeats?.set(target.hostId, heartbeat);
        return (
          network.beforeHeartbeat?.(target.hostId, heartbeat.host.hostId) ?? Effect.void
        ).pipe(
          Effect.andThen(
            network.authenticateHeartbeats === true
              ? service.getStatus.pipe(
                  Effect.flatMap((status) =>
                    status.membership?.voters.includes(heartbeat.host.hostId) === true
                      ? service.peerHeartbeat(heartbeat, heartbeat.host.hostId)
                      : Effect.fail(
                          new TessEntityServiceModule.TessEntityError({
                            code: "invalid_state",
                            detail: "peer_member_required",
                          }),
                        ),
                  ),
                )
              : service.peerHeartbeat(heartbeat, undefined),
          ),
          Effect.flatMap((receipt) => {
            const delayMs = network.injectHeartbeatProcessingMs;
            if (delayMs === undefined) return Effect.succeed(receipt);
            // The responder spends delayMs between receipt and response; the sender's clock
            // advances by the same amount, so the two clocks stay equal across the exchange.
            network.advanceSenderClock?.(delayMs);
            return Effect.succeed({ ...receipt, processingMs: receipt.processingMs + delayMs });
          }),
        );
      }),
    writeLease: (target, lease) =>
      call(target, "writeLease", (service) =>
        service
          .peerWriteLease(lease)
          .pipe(
            Effect.tap((response) =>
              response.accepted
                ? (network.afterLeaseVote?.(target.hostId, lease.hostId) ?? Effect.void)
                : Effect.void,
            ),
          ),
      ),
    writePin: (target, pin) => call(target, "writePin", (service) => service.peerWritePin(pin)),
    writeMembership: (target, membership) =>
      call(target, "writeMembership", (service) => service.peerWriteMembership(membership)),
    installSnapshot: (target, snapshot) =>
      call(target, "installSnapshot", (service) => service.peerInstallSnapshot(snapshot)),
    appendChanges: (target, changes) =>
      call(target, "appendChanges", (service) => service.peerAppendChanges(changes)),
    changesSince: (target, sequence) =>
      call(target, "changesSince", (service) => service.peerChangesSince(sequence)),
    mergeOfflineChanges: (target, batch) =>
      call(target, "mergeOfflineChanges", (service) => {
        network.countOfflineMerges?.();
        return service.peerMergeOfflineChanges(batch);
      }),
    activate: (target, request) =>
      call(target, "activate", (service) => service.peerActivate(request)),
    deactivate: (target, request) =>
      call(target, "deactivate", (service) => service.peerDeactivate(request)),
    prepareSecretHandoff: (target) =>
      call(target, "prepareSecretHandoff", (service) => service.peerPrepareSecretHandoff()).pipe(
        Effect.tap(() =>
          network.afterSecretPrepare === undefined
            ? Effect.void
            : network.afterSecretPrepare(target.hostId).pipe(Effect.orDie),
        ),
      ),
    receiveSecretHandoff: (target, request) =>
      call(target, "receiveSecretHandoff", (service) => service.peerReceiveSecretHandoff(request)),
    machineSetup: (target) =>
      Effect.succeed({
        setup: target.machineSetup ?? {
          ...readyMachineSetup,
          state: "unapproved" as const,
          approved: false,
        },
      }),
  };
};

interface HostFixture {
  readonly id: string;
  readonly stateDir: string;
  readonly service: TessEntityServiceModule.TessEntityService["Service"];
  readonly provider: MemoryProvider;
}

interface Cluster {
  readonly hosts: ReadonlyArray<HostFixture>;
  readonly network: Network;
  readonly transportLayer: Layer.Layer<TessEntityTransport>;
  readonly byId: (id: string) => HostFixture;
}

const serviceConfig = (
  id: string,
  stateDir: string,
  options?: {
    readonly resources?: Record<string, import("@t3tools/contracts").TessEntityResourceUsage>;
    readonly activeReply?: { value: boolean };
  },
) => ({
  stateDir,
  localHost: {
    hostId: id,
    environmentId: null,
    kind: id === "vps" ? ("vps" as const) : id === "dell" ? ("dell" as const) : ("imac" as const),
    label: id,
    urls: [`memory://${id}`],
    capabilities,
    machineSetup: readyMachineSetup,
  },
  leaseDurationMs: 1_000,
  leaseSkewMarginMs: 100,
  heartbeatIntervalMs: 100,
  ...(options?.resources === undefined ? {} : { sampleResources: () => options.resources![id]! }),
  ...(options?.activeReply === undefined
    ? {}
    : { hasActiveReply: Effect.sync(() => options.activeReply!.value) }),
});

const makeCluster = (options?: {
  readonly holdQuiesceOn?: string;
  readonly failSecretImportOn?: string;
  readonly resources?: Record<string, import("@t3tools/contracts").TessEntityResourceUsage>;
  readonly activeReply?: { value: boolean };
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseClock = yield* Clock.Clock;
    const network: Network = {
      services: new Map(),
      blocked: new Set(),
      baseClock,
      lastHeartbeats: new Map(),
    };
    const transportLayer = Layer.succeed(TessEntityTransport, networkTransport(network));
    const fixtures: HostFixture[] = [];
    for (const id of ["imac", "vps", "dell"]) {
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: `tess-entity-${id}-` });
      const provider = yield* makeMemoryProvider({
        holdQuiesce: options?.holdQuiesceOn === id,
        failSecretImport: options?.failSecretImportOn === id,
      });
      const layer = TessEntityServiceModule.layerWithConfig(
        serviceConfig(id, stateDir, options),
      ).pipe(Layer.provide(transportLayer), Layer.provide(provider.layer));
      const context = yield* Layer.build(layer);
      const service = Context.get(context, TessEntityServiceModule.TessEntityService);
      fixtures.push({ id, stateDir, service, provider });
      network.services.set(id, service);
    }
    for (const fixture of fixtures) {
      for (const id of ["imac", "vps", "dell"]) {
        if (id !== fixture.id) yield* fixture.service.registerHost(host(id));
      }
    }
    return {
      hosts: fixtures,
      network,
      transportLayer,
      byId: (id: string) => {
        const found = fixtures.find((fixture) => fixture.id === id);
        if (found === undefined) throw new Error(`missing host ${id}`);
        return found;
      },
    } satisfies Cluster;
  });

const withCluster = <A, E, R>(
  body: (cluster: Cluster) => Effect.Effect<A, E, R>,
  options?: {
    readonly holdQuiesceOn?: string;
    readonly failSecretImportOn?: string;
    readonly resources?: Record<string, import("@t3tools/contracts").TessEntityResourceUsage>;
    readonly activeReply?: { value: boolean };
  },
) =>
  Effect.gen(function* () {
    const cluster = yield* makeCluster(options);
    return yield* body(cluster);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const activateImac = (cluster: Cluster) =>
  Effect.gen(function* () {
    const service = cluster.byId("imac").service;
    yield* service.recoverNow;
    return yield* service.setMembership({
      voters: ["imac", "vps", "dell"],
      reason: "Form the three-host test cluster.",
    });
  });

const replicate = (fixture: HostFixture, text: string) =>
  Effect.gen(function* () {
    yield* Ref.set(fixture.provider.state, portable(text));
    return yield* fixture.service.publishLocalState({ waitForReplication: true });
  });

describe("TessEntityService", () => {
  it.effect(
    "keeps a machine reachable when its Tailscale URL answers and refuses the heartbeat",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          cluster.network.answeredRefusals = new Set(["vps"]);
          yield* imac.service.heartbeatNow;
          const vps = (yield* imac.service.listHosts).find((host) => host.hostId === "vps");
          expect(vps?.reachable).toBe(true);
        }),
      ),
  );

  it.effect("an answered refusal keeps a machine reachable only for a bounded repair window", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        cluster.network.answeredRefusals = new Set(["vps"]);
        yield* imac.service.heartbeatNow;
        expect(
          (yield* imac.service.listHosts).find((host) => host.hostId === "vps")?.reachable,
        ).toBe(true);
        yield* imac.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        expect(
          (yield* imac.service.listHosts).find((host) => host.hostId === "vps")?.reachable,
        ).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps independent linked hosts reachable across separate voting groups and recovers after misses",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          cluster.network.authenticateHeartbeats = true;
          yield* imac.service.registerHost({ ...host("vps"), lastSeenAt: null, reachable: false });
          yield* vps.service.registerHost({ ...host("imac"), lastSeenAt: null, reachable: false });
          yield* imac.service.heartbeatNow;
          yield* vps.service.heartbeatNow;
          expect(
            (yield* imac.service.listHosts).find((entry) => entry.hostId === "vps"),
          ).toMatchObject({
            reachable: true,
          });
          expect(
            (yield* vps.service.listHosts).find((entry) => entry.hostId === "imac"),
          ).toMatchObject({
            reachable: true,
          });
          expect((yield* imac.service.getStatus).membership?.voters).toEqual(["imac"]);
          expect((yield* vps.service.getStatus).membership?.voters).toEqual(["vps"]);
          expect((yield* imac.service.getStatus).heartbeatError).toBeNull();
          expect((yield* vps.service.getStatus).heartbeatError).toBeNull();

          cluster.network.blocked.add("vps");
          yield* imac.service.heartbeatNow;
          yield* imac.service.heartbeatNow;
          expect(
            (yield* imac.service.listHosts).find((entry) => entry.hostId === "vps")?.reachable,
          ).toBe(true);
          yield* imac.service.heartbeatNow;
          expect(
            (yield* imac.service.listHosts).find((entry) => entry.hostId === "vps")?.reachable,
          ).toBe(false);
          cluster.network.blocked.delete("vps");
          yield* imac.service.heartbeatNow;
          expect(
            (yield* imac.service.listHosts).find((entry) => entry.hostId === "vps")?.reachable,
          ).toBe(true);
        }),
      ),
  );

  it.effect("rejects a non-member heartbeat without accepting its state", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const vps = cluster.byId("vps");
        yield* vps.service.recoverNow;
        const before = yield* vps.service.getStatus;
        const result = yield* vps.service
          .peerHeartbeat(
            {
              host: { ...host("imac"), label: "changed by heartbeat", reachable: false },
              lease: null,
              pin: {
                hostId: "imac",
                reason: "unwanted pin",
                revision: 7,
                updatedAt: "1970-01-01T00:00:00.000Z",
              },
              migration: null,
              membership: {
                epoch: 7,
                voters: ["imac", "vps"],
                updatedAt: "1970-01-01T00:00:00.000Z",
                reason: "unwanted membership",
              },
            },
            "imac",
          )
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toMatchObject({
            code: "invalid_state",
            detail: "The heartbeat sender is not a voting member.",
          });
        }
        const after = yield* vps.service.getStatus;
        expect(after.membership).toEqual(before.membership);
        expect(after.pin).toEqual(before.pin);
        expect(after.hosts.find((entry) => entry.hostId === "imac")).toEqual(
          before.hosts.find((entry) => entry.hostId === "imac"),
        );
      }),
    ),
  );

  it.effect("accepts heartbeats from voting members and propagates authority", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        cluster.network.authenticateHeartbeats = true;
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* imac.service.heartbeatNow;
        const status = yield* vps.service.getStatus;
        expect(status.membership?.voters).toEqual(["imac", "vps", "dell"]);
        expect(status.policy?.failoverHostId).toBe("vps");
        expect(
          (yield* vps.service.listHosts).find((entry) => entry.hostId === "imac"),
        ).toMatchObject({ reachable: true });
      }),
    ),
  );

  it.effect("ten idle heartbeats with unreachable peers leave the store file untouched", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        // The first beats replicate the initial state and report its version.
        yield* imac.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        cluster.network.blocked.add("vps");
        cluster.network.blocked.add("dell");
        const storePath = `${imac.stateDir}/tess/entity/entity-store.json`;
        const before = NodeFS.statSync(storePath).ino;
        for (let beat = 0; beat < 10; beat++) yield* imac.service.heartbeatNow;
        expect(NodeFS.statSync(storePath).ino).toBe(before);
      }),
    ),
  );

  it.effect(
    "an idle heartbeat neither captures nor appends, and live awareness alone appends nothing",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* Ref.set(imac.provider.state, portable("settled"));
          yield* imac.service.heartbeatNow;
          const captures = yield* Ref.get(imac.provider.captureCalls);
          const sequences = (yield* imac.service.getLog).changes.map((change) => change.sequence);
          for (let beat = 0; beat < 10; beat++) yield* imac.service.heartbeatNow;
          expect(yield* Ref.get(imac.provider.captureCalls)).toBe(captures);

          yield* Ref.update(imac.provider.state, (state) => ({
            ...state,
            live: { ...state.live, focusedThreadId: "thread-busy" },
          }));
          yield* imac.service.heartbeatNow;
          expect(yield* Ref.get(imac.provider.captureCalls)).toBe(captures + 1);
          expect((yield* imac.service.getLog).changes.map((change) => change.sequence)).toEqual(
            sequences,
          );

          yield* Ref.set(imac.provider.state, portable("new memory"));
          yield* imac.service.heartbeatNow;
          expect((yield* imac.service.getLog).changes.length).toBe(sequences.length + 1);
        }),
      ),
  );

  it.effect("model and speech placement read the running service, not the store file", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        yield* imac.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        const storePath = `${imac.stateDir}/tess/entity/entity-store.json`;
        NodeFS.renameSync(storePath, `${storePath}.moved`);
        cluster.network.blocked.add("vps");
        for (let beat = 0; beat < 3; beat++) yield* imac.service.heartbeatNow;
        const placement = yield* readLocalTessEntityState(imac.stateDir);
        expect(placement.localHostId).toBe("imac");
        expect(placement.hosts.find((host) => host.hostId === "vps")?.reachable).toBe(false);
        expect(NodeFS.existsSync(storePath)).toBe(false);
      }),
    ),
  );

  it.effect("marks a machine unreachable only after repeated heartbeat misses", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        cluster.network.blocked.add("vps");
        yield* imac.service.heartbeatNow;
        expect(
          (yield* imac.service.listHosts).find((host) => host.hostId === "vps")?.reachable,
        ).toBe(true);
        yield* imac.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        expect(
          (yield* imac.service.listHosts).find((host) => host.hostId === "vps")?.reachable,
        ).toBe(false);
      }),
    ),
  );

  it.effect("activates immediately on a single-machine install", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const status = yield* imac.service.recoverNow;
        expect(status).toMatchObject({ activeHostId: "imac", localRole: "active" });
        expect(status.membership?.voters).toEqual(["imac"]);
        expect(status.lease?.generation).toBe(1);
      }),
    ),
  );
  it.effect("merging two single-host owners leaves the membership writer as the only owner", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* imac.service.recoverNow;
        yield* vps.service.recoverNow;
        expect(yield* imac.service.getStatus).toMatchObject({ activeHostId: "imac" });
        expect(yield* vps.service.getStatus).toMatchObject({ activeHostId: "vps" });
        yield* Ref.set(imac.provider.state, portable("imac owner state"));
        yield* imac.service.publishLocalState();
        yield* Ref.set(vps.provider.state, portable("vps owner state"));
        yield* vps.service.publishLocalState();

        yield* imac.service.setMembership({
          voters: ["imac", "vps"],
          reason: "Merge two formerly independent machines.",
        });

        expect(yield* imac.service.getStatus).toMatchObject({
          activeHostId: "imac",
          localRole: "active",
        });
        const vpsStatus = yield* vps.service.getStatus;
        expect(vpsStatus.activeHostId).toBe("imac");
        expect(vpsStatus.lease?.generation).toBe(2);
        expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
        yield* imac.service.heartbeatNow;
        yield* vps.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        const mergedState = yield* Ref.get(vps.provider.state);
        expect(conversationText(mergedState)).toContain("imac owner state");
        expect(conversationText(mergedState)).toContain("vps owner state");
        expect(conversationOccurrences(mergedState, "vps owner state")).toBe(1);
      }),
    ),
  );

  it.effect("moves the only active Tess with snapshot and change-stream continuity", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const change = yield* replicate(imac, "remember the migration");
        expect(change.sequence).toBe(1);
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain(
          "remember the migration",
        );

        const moved = yield* imac.service.moveNow({ targetHostId: "vps", reason: "test move" });
        expect(moved.migration).toMatchObject({
          sourceHostId: "imac",
          targetHostId: "vps",
          phase: "completed",
          generation: 3,
        });
        expect(moved.status.activeHostId).toBe("vps");
        expect(yield* vps.service.getStatus).toMatchObject({
          activeHostId: "vps",
          localRole: "active",
        });
        expect(yield* imac.service.getStatus).toMatchObject({ localRole: "standby" });
        expect(yield* Ref.get(vps.provider.mode)).toBe("active");
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");

        const log = yield* vps.service.getLog;
        expect(log.changes.map((entry) => entry.sequence)).toEqual([1, 2, 3]);

        const targetLog = yield* vps.service.getLog;
        expect(targetLog.migrations[0]).toMatchObject({
          sourceHostId: "imac",
          targetHostId: "vps",
          phase: "completed",
          generation: 3,
        });

        yield* vps.service.heartbeatNow;
        const dellLog = yield* cluster.byId("dell").service.getLog;
        expect(dellLog.changes.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
        expect(conversationText(yield* Ref.get(cluster.byId("dell").provider.state))).toContain(
          "remember the migration",
        );
      }),
    ),
  );

  it.effect("bounds outstanding secret handoffs and releases expired slots", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const service = cluster.byId("vps").service;
        for (let count = 0; count < 64; count++) {
          yield* service.peerPrepareSecretHandoff("imac");
        }
        const overflow = yield* service.peerPrepareSecretHandoff("imac").pipe(Effect.result);
        expect(overflow._tag).toBe("Failure");
        yield* TestClock.adjust("2 minutes");
        expect(yield* service.peerPrepareSecretHandoff("imac")).toHaveProperty("handoffId");
      }),
    ),
  );

  it.effect("reports the completed move immediately despite historical catch-up records", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "remember the completed move");
        cluster.network.authenticateHeartbeats = true;

        const before = yield* imac.service.getStatus;
        const stale = {
          migrationId: "interrupted-before-this-move",
          sourceHostId: "imac",
          targetHostId: "vps",
          reason: "previous attempt",
          phase: "catching_up" as const,
          generation: null,
          sourceVersion: 1,
          targetVersion: 0,
          startedAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          completedAt: null,
          error: null,
        };
        yield* vps.service.peerHeartbeat(
          { host: host("imac"), lease: before.lease, pin: before.pin, migration: stale },
          "imac",
        );
        expect((yield* vps.service.getStatus).migration?.phase).toBe("catching_up");

        yield* TestClock.adjust("1 millis");
        const moved = yield* imac.service.moveNow({ targetHostId: "vps" });
        expect(moved.status.migration).toEqual(moved.migration);
        const targetStatus = yield* vps.service.getStatus;
        expect(targetStatus.activeHostId).toBe("vps");
        expect(targetStatus.migration).toMatchObject({
          migrationId: moved.migration.migrationId,
          phase: "completed",
          generation: moved.migration.generation,
        });

        yield* imac.service.peerHeartbeat(
          { host: host("vps"), lease: targetStatus.lease, pin: targetStatus.pin, migration: stale },
          "vps",
        );
        expect((yield* imac.service.getStatus).migration).toEqual(moved.migration);
      }),
    ),
  );

  it.effect("carries connector secrets only to the move target, ready for immediate use", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        const connectorSecret = {
          secretName: "tess-runtime-YXBpS2V5",
          valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
        } satisfies TessEntityConnectorSecret;
        yield* Ref.set(imac.provider.connectorSecrets, [connectorSecret]);

        const moved = yield* imac.service.moveNow({ targetHostId: "vps", reason: "secret move" });

        expect(moved.status.activeHostId).toBe("vps");
        expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([connectorSecret]);
        expect(
          Buffer.from(
            (yield* Ref.get(vps.provider.connectorSecrets))[0]!.valueBase64,
            "base64",
          ).toString("utf8"),
        ).toBe("test-openai-key");
        expect(yield* Ref.get(dell.provider.connectorSecrets)).toEqual([]);
      }),
    ),
  );

  it.effect("syncs connector secrets only to the failover host during routine replication", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        const connectorSecret = {
          secretName: "tess-runtime-YXBpS2V5",
          valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
        } satisfies TessEntityConnectorSecret;
        yield* Ref.set(imac.provider.connectorSecrets, [connectorSecret]);

        yield* imac.service.heartbeatNow;

        expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([connectorSecret]);
        expect(yield* Ref.get(dell.provider.connectorSecrets)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "syncs secrets to the single other approved voter when no failover host is configured",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          yield* activateImac(cluster);
          yield* imac.service.setMembership({ voters: ["imac", "vps"] });
          const connectorSecret = {
            secretName: "tess-runtime-YXBpS2V5",
            valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
          } satisfies TessEntityConnectorSecret;
          yield* Ref.set(imac.provider.connectorSecrets, [connectorSecret]);

          yield* imac.service.heartbeatNow;

          expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([connectorSecret]);
          expect((yield* imac.service.getStatus).failoverSecretsWarning ?? null).toBeNull();
        }),
      ),
  );

  it.effect("sender drops a secret handoff when the failover target changes mid-handoff", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* Ref.set(imac.provider.connectorSecrets, [
          {
            secretName: "tess-runtime-YXBpS2V5",
            valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
          },
        ]);
        cluster.network.afterSecretPrepare = () =>
          imac.service.setPolicy({ failoverHostId: "dell" }).pipe(Effect.asVoid);

        yield* imac.service.heartbeatNow;

        expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([]);
      }),
    ),
  );

  it.effect("receiver refuses a secret handoff once its own view drops it as failover", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* imac.service.heartbeatNow;
        yield* Ref.set(imac.provider.connectorSecrets, [
          {
            secretName: "tess-runtime-YXBpS2V5",
            valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
          },
        ]);
        // vps learns of a newer policy naming dell before the sender re-checks its own view.
        cluster.network.afterSecretPrepare = (hostId) =>
          Effect.gen(function* () {
            const last = cluster.network.lastHeartbeats!.get(hostId)!;
            const policy = last.policy!;
            yield* vps.service.peerHeartbeat({
              ...last,
              sentAtMs: (last.sentAtMs ?? 0) + 1,
              policy: { ...policy, failoverHostId: "dell", revision: policy.revision + 1 },
            });
          });

        yield* imac.service.heartbeatNow;

        expect((yield* vps.service.getStatus).policy?.failoverHostId).toBe("dell");
        expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([]);
      }),
    ),
  );

  it.effect("syncs secrets nowhere and warns when failover is ambiguous", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        const connectorSecret = {
          secretName: "tess-runtime-YXBpS2V5",
          valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
        } satisfies TessEntityConnectorSecret;
        yield* Ref.set(imac.provider.connectorSecrets, [connectorSecret]);

        yield* imac.service.heartbeatNow;

        expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([]);
        expect(yield* Ref.get(dell.provider.connectorSecrets)).toEqual([]);
        expect((yield* imac.service.getStatus).failoverSecretsWarning).toContain(
          "pick a failover machine",
        );
      }),
    ),
  );

  it.effect("keeps Tess on the source and surfaces a failed connector-secret handoff", () =>
    withCluster(
      (cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          yield* activateImac(cluster);
          yield* Ref.set(imac.provider.connectorSecrets, [
            {
              secretName: "tess-runtime-YXBpS2V5",
              valueBase64: Buffer.from("test-openai-key", "utf8").toString("base64"),
            },
          ]);

          const error = yield* imac.service.moveNow({ targetHostId: "vps" }).pipe(Effect.flip);

          expect(error).toMatchObject({ code: "host_unreachable" });
          expect(error.message).toContain("Connector secret handoff to vps failed");
          expect(yield* Ref.get(imac.provider.mode)).toBe("active");
          expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
          expect(yield* Ref.get(vps.provider.connectorSecrets)).toEqual([]);
          expect(yield* imac.service.getStatus).toMatchObject({
            activeHostId: "imac",
            migration: expect.objectContaining({ phase: "failed" }),
          });
        }),
      { failSecretImportOn: "vps" },
    ),
  );

  it.effect("quiesces a mid-turn migration before fencing and activation", () =>
    withCluster(
      (cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          yield* activateImac(cluster);
          yield* replicate(imac, "half a sentence");
          const fiber = yield* imac.service.moveNow({ targetHostId: "vps" }).pipe(Effect.forkChild);
          yield* Effect.forEach(Array.from({ length: 12 }), () => Effect.yieldNow, {
            discard: true,
          });
          const during = yield* imac.service.getStatus;
          expect(during.migration?.phase).toBe("quiescing");
          expect(during.activeHostId).toBe("imac");
          expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
          if (imac.provider.quiesceGate === null) throw new Error("missing quiesce gate");
          yield* Deferred.complete(imac.provider.quiesceGate, Effect.void);
          yield* Fiber.join(fiber);
          expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
          expect(yield* Ref.get(vps.provider.mode)).toBe("active");
          expect(yield* vps.service.getStatus).toMatchObject({ activeHostId: "vps" });
        }),
      { holdQuiesceOn: "imac" },
    ),
  );

  it.effect("keeps the move target on the transferred version until activation", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "state at the handoff boundary");

        const beforeActivation = yield* Ref.make<{
          role: string;
          version: number;
        } | null>(null);
        cluster.network.afterLeaseVote = (hostId, leaseOwnerId) =>
          hostId === "vps" && leaseOwnerId === "vps"
            ? Effect.gen(function* () {
                yield* vps.service.heartbeatNow;
                const status = yield* vps.service.recoverNow;
                yield* Ref.set(beforeActivation, {
                  role: status.localRole,
                  version: status.localStateVersion,
                });
              })
            : Effect.void;

        const moved = yield* imac.service.moveNow({ targetHostId: "vps" });
        expect(yield* Ref.get(beforeActivation)).toEqual({
          role: "standby",
          version: moved.migration.sourceVersion,
        });
        expect((yield* vps.service.getStatus).localRole).toBe("active");
      }),
    ),
  );

  it.effect("resumes the source when migration fails before a new lease is attempted", () =>
    withCluster(
      (cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* replicate(imac, "state that stays home");
          const fiber = yield* imac.service
            .moveNow({ targetHostId: "vps" })
            .pipe(Effect.flip, Effect.forkChild);
          yield* Effect.forEach(Array.from({ length: 12 }), () => Effect.yieldNow, {
            discard: true,
          });
          expect((yield* imac.service.getStatus).migration?.phase).toBe("quiescing");
          cluster.network.blocked.add("vps");
          if (imac.provider.quiesceGate === null) throw new Error("missing quiesce gate");
          yield* Deferred.complete(imac.provider.quiesceGate, Effect.void);
          const error = yield* Fiber.join(fiber);
          expect(error).toMatchObject({ code: "host_unreachable" });
          expect(yield* Ref.get(imac.provider.mode)).toBe("active");
          expect((yield* imac.service.getStatus).migration?.phase).toBe("failed");
        }),
      { holdQuiesceOn: "imac" },
    ),
  );

  it.effect("resumes the source when the migration lease cannot earn quorum", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "state that survives a failed lease");
        const wedge = yield* vps.service.peerWritePin({
          hostId: "dell",
          reason: "test wedge",
          revision: 1,
          updatedAt: "1970-01-01T00:00:01.000Z",
        });
        expect(wedge.accepted).toBe(true);
        const dellWedge = yield* cluster.byId("dell").service.peerWritePin({
          hostId: "dell",
          reason: "test wedge",
          revision: 1,
          updatedAt: "1970-01-01T00:00:01.000Z",
        });
        expect(dellWedge.accepted).toBe(true);

        const error = yield* imac.service.moveNow({ targetHostId: "vps" }).pipe(Effect.flip);
        expect(error).toMatchObject({ code: "quorum_unavailable" });
        expect(yield* Ref.get(imac.provider.mode)).toBe("active");
        expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
        expect((yield* imac.service.getStatus).activeHostId).toBe("imac");
        expect((yield* imac.service.getStatus).migration?.phase).toBe("failed");
      }),
    ),
  );

  it.effect("restores durable state and ownership after a process restart", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const original = cluster.byId("imac");
        yield* activateImac(cluster);
        yield* replicate(original, "state before restart");
        const before = yield* original.service.getStatus;
        cluster.network.services.delete("imac");

        const provider = yield* makeMemoryProvider();
        const layer = TessEntityServiceModule.layerWithConfig(
          serviceConfig("imac", original.stateDir),
        ).pipe(Layer.provide(cluster.transportLayer), Layer.provide(provider.layer));
        const context = yield* Layer.build(layer);
        const restarted = Context.get(context, TessEntityServiceModule.TessEntityService);
        cluster.network.services.set("imac", restarted);

        const status = yield* restarted.recoverNow;
        expect(status).toMatchObject({ activeHostId: "imac", localRole: "active" });
        expect(status.lease?.generation).toBe(before.lease?.generation);
        expect(yield* Ref.get(provider.mode)).toBe("active");
        expect(conversationText(yield* Ref.get(provider.state))).toContain("state before restart");
        yield* restarted.heartbeatNow;
        expect((yield* restarted.getLog).changes.map((change) => change.sequence)).toEqual([1]);
      }),
    ),
  );

  it.effect("fails over after lease expiry and fences the crashed host's old generation", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        const original = yield* replicate(imac, "state before crash");
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* dell.service.heartbeatNow;
        cluster.network.services.delete("imac");
        yield* TestClock.adjust("600 millis");

        const recovered = yield* vps.service.recoverNow;
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
        expect(recovered.lease?.generation).toBe(3);
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain(
          "state before crash",
        );
        const recoveryLog = yield* vps.service.getLog;
        expect(recoveryLog.migrations[0]).toMatchObject({
          sourceHostId: "imac",
          targetHostId: "vps",
          phase: "completed",
          generation: 3,
        });

        cluster.network.services.set("imac", imac.service);
        yield* vps.service.heartbeatNow;
        expect(yield* imac.service.getStatus).toMatchObject({
          activeHostId: "vps",
          localRole: "standby",
        });
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");

        const staleResult = yield* vps.service
          .peerAppendChanges([{ ...original, sequence: 99, state: portable("stale write") }])
          .pipe(Effect.flip);
        expect(staleResult).toMatchObject({ code: "stale_generation" });
        expect(conversationText(yield* Ref.get(vps.provider.state))).not.toContain("stale write");
      }),
    ),
  );

  it.effect("uses the named always-on box as the first failover writer", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        expect((yield* imac.service.getStatus).policy?.failoverHostId).toBeNull();
        yield* imac.service.registerHost({ ...host("vps"), tailscaleNodeId: "node-vps" });
        const policy = yield* imac.service.setPolicy({ failoverHostId: "vps" });
        expect(policy.policy.failoverHostId).toBe("vps");
        yield* replicate(imac, "state copied to the box");
        yield* imac.service.heartbeatNow;
        const syncedBox = (yield* imac.service.listHosts).find((host) => host.hostId === "vps");
        expect(syncedBox?.lastStateSyncAt).not.toBeNull();
        yield* vps.service.heartbeatNow;
        yield* dell.service.heartbeatNow;
        const syncedBoxAfterHeartbeat = (yield* imac.service.listHosts).find(
          (host) => host.hostId === "vps",
        );
        expect(syncedBoxAfterHeartbeat?.lastStateSyncAt).toBe(syncedBox?.lastStateSyncAt);
        expect(syncedBoxAfterHeartbeat?.tailscaleNodeId).toBe("node-vps");
        yield* TestClock.adjust("900 millis");
        cluster.network.services.delete("imac");
        yield* vps.service.heartbeatNow;
        yield* TestClock.adjust("200 millis");

        const quietStandby = yield* dell.service.recoverNow;
        expect(quietStandby.activeHostId).not.toBe("dell");

        const recovered = yield* vps.service.recoverNow;
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain(
          "state copied to the box",
        );
        const turnedOff = yield* vps.service.setPolicy({ failoverHostId: null });
        expect(turnedOff.policy.failoverHostId).toBeNull();
      }),
    ),
  );

  it.effect("lets only the agreed preferred box hold a two-voter lease alone", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({ voters: ["imac", "vps"] });
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* imac.service.heartbeatNow;
        yield* vps.service.heartbeatNow;

        cluster.network.blocked.add("imac");
        cluster.network.blocked.add("vps");
        yield* TestClock.adjust("600 millis");
        yield* imac.service.heartbeatNow;
        const early = yield* vps.service.recoverNow.pipe(Effect.flip);
        expect(early).toMatchObject({ code: "active_elsewhere" });
        // The preferred box may hold the lease alone, so it waits the skew margin (250ms
        // in this harness) past the nominal expiry before taking over.
        yield* TestClock.adjust("700 millis");
        yield* vps.service.heartbeatNow;
        const recovered = yield* vps.service.recoverNow;
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
        expect(recovered.lease?.generation).toBe(3);

        yield* TestClock.adjust("600 millis");
        yield* vps.service.heartbeatNow;
        yield* TestClock.adjust("500 millis");
        expect(yield* vps.service.getStatus).toMatchObject({ activeHostId: "vps" });

        const noVote = yield* imac.service.recoverNow.pipe(Effect.flip);
        expect(noVote).toMatchObject({ code: "quorum_unavailable" });
        expect(yield* imac.service.publishLocalState().pipe(Effect.flip)).toMatchObject({
          code: "not_active",
        });

        cluster.network.blocked.clear();
        yield* vps.service.heartbeatNow;
        expect(yield* imac.service.getStatus).toMatchObject({
          activeHostId: "vps",
          localRole: "standby",
        });
      }),
    ),
  );

  it.effect("extends the solo-takeover wait by the measured skew but always recovers", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        // vps keeps its own clock, 5 s fast against the shared test clock imac reads.
        const baseClock = yield* Clock.Clock;
        const vpsClock = {
          ...baseClock,
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + 5000,
          currentTimeMillis: Effect.map(baseClock.currentTimeMillis, (millis) => millis + 5000),
          currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe() + 5_000_000_000n,
          currentTimeNanos: Effect.map(
            baseClock.currentTimeNanos,
            (nanos) => nanos + 5_000_000_000n,
          ),
        };
        const onVpsClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, Clock.Clock, vpsClock);
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({ voters: ["imac", "vps"] });
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* imac.service.heartbeatNow;
        yield* onVpsClock(vps.service.heartbeatNow);
        yield* onVpsClock(vps.service.heartbeatNow);

        cluster.network.blocked.add("imac");
        cluster.network.blocked.add("vps");
        // At t=400 the measurement is still fresh, so the 5 s skew extends the takeover wait
        // well past the plain expiry + margin boundary, which vps's fast clock has already passed.
        yield* TestClock.adjust("400 millis");
        const early = yield* onVpsClock(vps.service.recoverNow).pipe(Effect.flip);
        expect(early).toMatchObject({ code: "active_elsewhere" });
        expect((yield* onVpsClock(vps.service.getStatus)).clockSkewWarning).toBe(
          "clock skew too large",
        );

        // Past expiry + margin + the measured 5 s skew, the dead peer is taken over.
        yield* TestClock.adjust("1000 millis");
        const recovered = yield* onVpsClock(vps.service.recoverNow);
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
      }),
    ),
  );

  it.effect("discounts responder processing time so equal clocks measure near-zero skew", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const baseClock = yield* Clock.Clock;
        let elapsedMs = 0;
        const imacClock = {
          ...baseClock,
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + elapsedMs,
          currentTimeMillis: Effect.map(baseClock.currentTimeMillis, (ms) => ms + elapsedMs),
        };
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({ voters: ["imac", "vps"] });
        cluster.network.blocked.add("dell");
        cluster.network.injectHeartbeatProcessingMs = 400;
        cluster.network.advanceSenderClock = (ms) => {
          elapsedMs += ms;
        };
        yield* Effect.provideService(imac.service.heartbeatNow, Clock.Clock, imacClock);
        // A 400 ms responder delay would fake a -200 ms offset without the processing-time
        // correction - double the 100 ms margin. With it, no skew warning appears.
        expect(
          (yield* Effect.provideService(imac.service.getStatus, Clock.Clock, imacClock))
            .clockSkewWarning ?? null,
        ).toBeNull();
      }),
    ),
  );

  it.effect("closes the clock-skew window on both sides of a two-voter lease", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({ voters: ["imac", "vps"] });
        yield* imac.service.setPolicy({ failoverHostId: "vps" });
        yield* imac.service.heartbeatNow;
        yield* vps.service.heartbeatNow;

        // Partition both voters so the holder cannot renew. The lease expires at t=1000
        // and the harness skew margin is 100ms, so the holder must fence itself at t=900
        // and the preferred box may not take over alone before t=1100.
        cluster.network.blocked.add("imac");
        cluster.network.blocked.add("vps");
        yield* TestClock.adjust("950 millis");

        const holderWrite = yield* imac.service.publishLocalState().pipe(Effect.flip);
        expect(holderWrite).toMatchObject({ code: "not_active" });

        yield* TestClock.adjust("100 millis");
        const earlyTakeover = yield* vps.service.recoverNow.pipe(Effect.flip);
        expect(earlyTakeover).toMatchObject({ code: "active_elsewhere" });

        yield* TestClock.adjust("100 millis");
        const recovered = yield* vps.service.recoverNow;
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
      }),
    ),
  );

  it.effect("acknowledges a newer lease before sending divergent state to its owner", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "replicated");
        yield* Ref.set(imac.provider.state, portable("offline suffix"));
        yield* imac.service.publishLocalState();
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* cluster.byId("dell").service.heartbeatNow;
        yield* TestClock.adjust("600 millis");

        let mergeRequests = 0;
        cluster.network.countOfflineMerges = () => {
          mergeRequests += 1;
        };
        const recovered = yield* vps.service.recoverNow;
        expect(recovered.localRole).toBe("active");
        expect(mergeRequests).toBe(0);
        yield* imac.service.heartbeatNow;
        expect(mergeRequests).toBeGreaterThan(0);
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain("offline suffix");
      }),
    ),
  );

  it.effect("keeps an artifact written before the old owner sees the new lease", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "replicated");
        const artifact = {
          path: "home/mind/offline.md",
          sha256: "078db58f728b4af8f6b9e2ed3cc9c6a676c9a56a3b0fbc4323dd11eb57b0f5c8",
          bytesBase64: "b2ZmbGluZQ==",
          updatedAt: "1970-01-01T00:00:00.000Z",
        };
        yield* Ref.update(imac.provider.state, (state) => ({ ...state, artifacts: [artifact] }));
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* cluster.byId("dell").service.heartbeatNow;
        yield* TestClock.adjust("600 millis");

        yield* vps.service.recoverNow;
        yield* vps.service.heartbeatNow;
        yield* imac.service.heartbeatNow;
        yield* vps.service.heartbeatNow;
        expect((yield* Ref.get(vps.provider.state)).artifacts).toEqual([artifact]);
        expect((yield* Ref.get(imac.provider.state)).artifacts).toEqual([artifact]);
      }),
    ),
  );

  it.effect(
    "replicates live settings rather than the merge-time capture after an offline merge",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          yield* imac.service.recoverNow;
          yield* vps.service.recoverNow;
          yield* imac.service.setMembership({
            voters: ["imac", "vps"],
            reason: "Merge two formerly independent machines.",
          });
          const settings = decodePortableSettings({
            tessRuntime: {},
            tessOwnerSettingsMigrationRevision: 0,
            tessVoiceHudEnabled: false,
            tessWakeWordEnabled: false,
            tessWakeWordSensitivity: "low",
            tessAutoSpeakResponses: false,
            tessFastRuntimeEnabled: false,
            tessVoiceProfile: null,
            tessModelSelection: null,
            tessWakeModel: {
              modelPath: "",
              threshold: 0.5,
              minConsecutiveFrames: 2,
              cooldownMs: 1_500,
              recordingEnabled: false,
            },
            ttsModelId: "fixture-tts",
            ttsVoiceId: "fixture-voice",
            ttsRate: 1.4,
            ttsModelUnloadTimeout: "never",
          });
          const liveSettings = { ...settings, ttsRate: 1.7 };
          yield* Ref.set(imac.provider.state, { ...portable("committed mind"), settings });
          // A settings write lands between the merge-time capture and the append: the first
          // capture after arming still sees 1.4, every later capture sees the live 1.7.
          let armedCaptureSeen = false;
          yield* Ref.set(imac.provider.captureHook, (_call, state) => {
            if (!armedCaptureSeen) {
              armedCaptureSeen = true;
              return state;
            }
            return { ...state, settings: liveSettings };
          });
          const response = yield* imac.service.peerMergeOfflineChanges({
            batchId: "offline-batch-1",
            sourceHostId: "vps",
            createdAt: "1970-01-01T00:00:00.000Z",
            changes: [
              {
                sequence: 1,
                generation: 1,
                hostId: "vps",
                createdAt: "1970-01-01T00:00:00.000Z",
                kind: "state",
                state: {
                  ...portable("offline divergent"),
                  settings: { ...settings, ttsRate: 2.0 },
                },
              },
            ],
          });
          expect(response.accepted).toBe(true);
          // The divergent branch's settings lose to committed-wins; the discard is not silent.
          const conflicts = (yield* imac.service.getStatus).offlineMergeConflicts ?? [];
          expect(conflicts).toHaveLength(1);
          expect(conflicts[0]).toMatchObject({ kind: "settings" });
          expect(conflicts[0]!.sizeBytes).toBeGreaterThan(0);
          const exported = yield* imac.service.exportOfflineMergeConflict(conflicts[0]!.id);
          expect(exported?.contentJson).toContain("ttsRate");
          // What a standby pulls is what replication ships: it must carry the live settings,
          // never the merge-time capture that predates the concurrent write.
          const replicated = yield* imac.service.peerChangesSince(0);
          const appended = replicated.changes.findLast((change) => change.kind === "state");
          expect(appended?.state.settings?.ttsRate).toBe(1.7);
          expect(conversationText(appended?.state ?? emptyTessEntityPortableState)).toContain(
            "offline divergent",
          );
        }),
      ),
  );

  it.effect(
    "rejects an offline merge whose artifact union exceeds the home cap without mutating",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* imac.service.recoverNow;
          yield* imac.service.setMembership({
            voters: ["imac", "vps"],
            reason: "Merge two formerly independent machines.",
          });
          const bigArtifact = (path: string, sizeBytes: number) => ({
            path,
            sha256: "a".repeat(64),
            bytesBase64: Buffer.alloc(sizeBytes, 1).toString("base64"),
            updatedAt: "1970-01-01T00:00:00.000Z",
          });
          // Each home fits the 24 MiB capture cap alone; their disjoint union does not.
          const committed = {
            ...portable("committed mind"),
            artifacts: [bigArtifact("home/a.bin", 13 * 1024 * 1024)],
          };
          yield* Ref.set(imac.provider.state, committed);
          const before = yield* Ref.get(imac.provider.state);
          const response = yield* imac.service.peerMergeOfflineChanges({
            batchId: "offline-batch-oversize",
            sourceHostId: "vps",
            createdAt: "1970-01-01T00:00:00.000Z",
            changes: [
              {
                sequence: 1,
                generation: 1,
                hostId: "vps",
                createdAt: "1970-01-01T00:00:00.000Z",
                kind: "state",
                state: {
                  ...portable("offline divergent"),
                  artifacts: [bigArtifact("home/b.bin", 13 * 1024 * 1024)],
                },
              },
            ],
          });
          expect(response.accepted).toBe(true);
          expect(response.mergedSequence).toBeNull();
          expect(response.reason).toContain("too large");
          // No mutation: the active home is byte-identical to before the merge attempt.
          const after = yield* Ref.get(imac.provider.state);
          expect(after).toEqual(before);
        }),
      ),
  );

  it.effect("fails the merge when a conflict copy cannot be written", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({ voters: ["imac", "vps"] });
        const baseSettings = decodePortableSettings({
          tessRuntime: {},
          tessOwnerSettingsMigrationRevision: 0,
          tessVoiceHudEnabled: false,
          tessWakeWordEnabled: false,
          tessWakeWordSensitivity: "low",
          tessAutoSpeakResponses: false,
          tessFastRuntimeEnabled: false,
          tessVoiceProfile: null,
          tessModelSelection: null,
          tessWakeModel: {
            modelPath: "",
            threshold: 0.5,
            minConsecutiveFrames: 2,
            cooldownMs: 1_500,
            recordingEnabled: false,
          },
          ttsModelId: "fixture-tts",
          ttsVoiceId: "fixture-voice",
          ttsRate: 1.5,
          ttsModelUnloadTimeout: "never",
        });
        const committed = { ...portable("committed mind"), settings: baseSettings };
        yield* Ref.set(imac.provider.state, committed);
        yield* Ref.set(imac.provider.failConflictWrites, "before");
        const before = yield* Ref.get(imac.provider.state);

        const outcome = yield* imac.service
          .peerMergeOfflineChanges({
            batchId: "offline-batch-write-failure",
            sourceHostId: "vps",
            createdAt: "1970-01-01T00:00:00.000Z",
            changes: [
              {
                sequence: 1,
                generation: 1,
                hostId: "vps",
                createdAt: "1970-01-01T00:00:00.000Z",
                kind: "state",
                state: {
                  ...portable("offline divergent"),
                  settings: { ...baseSettings, ttsRate: 1.9 },
                },
              },
            ],
          })
          .pipe(
            Effect.map((response) => ({ ok: true as const, response })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
        // The write failure fails the merge before any mutation so the peer retries.
        expect(outcome.ok).toBe(false);
        expect(yield* Ref.get(imac.provider.state)).toEqual(before);

        // A crash after the copy is durable but before the commit leaves the state untouched
        // and an orphan copy behind.
        yield* Ref.set(imac.provider.failConflictWrites, "after");
        const crashed = yield* imac.service
          .peerMergeOfflineChanges({
            batchId: "offline-batch-write-failure",
            sourceHostId: "vps",
            createdAt: "1970-01-01T00:00:00.000Z",
            changes: [
              {
                sequence: 1,
                generation: 1,
                hostId: "vps",
                createdAt: "1970-01-01T00:00:00.000Z",
                kind: "state",
                state: {
                  ...portable("offline divergent"),
                  settings: { ...baseSettings, ttsRate: 1.9 },
                },
              },
            ],
          })
          .pipe(Effect.flip);
        expect(crashed).toBeDefined();
        expect(yield* Ref.get(imac.provider.state)).toEqual(before);
        expect(yield* Ref.get(imac.provider.offlineMergeConflicts)).toHaveLength(1);

        // Recovery: the write succeeds on retry and the merge commits.
        yield* Ref.set(imac.provider.failConflictWrites, "none");
        const retried = yield* imac.service.peerMergeOfflineChanges({
          batchId: "offline-batch-write-failure",
          sourceHostId: "vps",
          createdAt: "1970-01-01T00:00:00.000Z",
          changes: [
            {
              sequence: 1,
              generation: 1,
              hostId: "vps",
              createdAt: "1970-01-01T00:00:00.000Z",
              kind: "state",
              state: {
                ...portable("offline divergent"),
                settings: { ...baseSettings, ttsRate: 1.9 },
              },
            },
          ],
        });
        expect(retried.accepted).toBe(true);
        expect(retried.mergedSequence).not.toBeNull();
        // Exactly one conflict copy despite the repeated attempt: retries de-dupe.
        expect(yield* Ref.get(imac.provider.offlineMergeConflicts)).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "rejects an offline merge whose voice-store union exceeds the cap before mutating",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* imac.service.recoverNow;
          yield* imac.service.setMembership({
            voters: ["imac", "vps"],
            reason: "Merge two formerly independent machines.",
          });
          const bigArtifact = (path: string, sizeBytes: number) => ({
            path,
            sha256: "a".repeat(64),
            bytesBase64: Buffer.alloc(sizeBytes, 1).toString("base64"),
            updatedAt: "1970-01-01T00:00:00.000Z",
          });
          // Voice stores count toward the same 24 MiB capture cap as home files.
          const committed = {
            ...portable("committed mind"),
            artifacts: [bigArtifact("voice-stores/a.bin", 16 * 1024 * 1024)],
          };
          yield* Ref.set(imac.provider.state, committed);
          const before = yield* Ref.get(imac.provider.state);
          const response = yield* imac.service.peerMergeOfflineChanges({
            batchId: "offline-batch-voice-oversize",
            sourceHostId: "vps",
            createdAt: "1970-01-01T00:00:00.000Z",
            changes: [
              {
                sequence: 1,
                generation: 1,
                hostId: "vps",
                createdAt: "1970-01-01T00:00:00.000Z",
                kind: "state",
                state: {
                  ...portable("offline divergent"),
                  artifacts: [bigArtifact("voice-stores/b.bin", 16 * 1024 * 1024)],
                },
              },
            ],
          });
          expect(response.mergedSequence).toBeNull();
          const after = yield* Ref.get(imac.provider.state);
          expect(after).toEqual(before);
          // The rejection reason stays visible after the batch is dropped.
          const rejection = (yield* imac.service.getStatus).offlineMergeRejection;
          expect(rejection?.reason).toContain("offline merge rejected: too large");
          expect(rejection?.sizeBytes).toBeGreaterThan(24 * 1024 * 1024);
        }),
      ),
  );

  it.effect("accepts an offline merge whose home and voice stores each fit their own cap", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* imac.service.recoverNow;
        yield* imac.service.setMembership({
          voters: ["imac", "vps"],
          reason: "Merge two formerly independent machines.",
        });
        const bigArtifact = (path: string, sizeBytes: number) => ({
          path,
          sha256: "a".repeat(64),
          bytesBase64: Buffer.alloc(sizeBytes, 1).toString("base64"),
          updatedAt: "1970-01-01T00:00:00.000Z",
        });
        yield* Ref.set(imac.provider.state, {
          ...portable("committed mind"),
          artifacts: [bigArtifact("home/a.bin", 16 * 1024 * 1024)],
        });
        const response = yield* imac.service.peerMergeOfflineChanges({
          batchId: "offline-batch-split-caps",
          sourceHostId: "vps",
          createdAt: "1970-01-01T00:00:00.000Z",
          changes: [
            {
              sequence: 1,
              generation: 1,
              hostId: "vps",
              createdAt: "1970-01-01T00:00:00.000Z",
              kind: "state",
              state: {
                ...portable("offline divergent"),
                artifacts: [bigArtifact("voice-stores/b.bin", 16 * 1024 * 1024)],
              },
            },
          ],
        });
        expect(response.mergedSequence).not.toBeNull();
        expect((yield* imac.service.getStatus).offlineMergeRejection ?? null).toBeNull();
      }),
    ),
  );

  it.effect("waits for local recovery to finish before moving to a named machine", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        yield* replicate(imac, "state before recovery");
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* dell.service.heartbeatNow;
        yield* TestClock.adjust("600 millis");

        const voting = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        cluster.network.afterLeaseVote = (hostId, owner) =>
          hostId === "imac" && owner === "vps"
            ? Deferred.succeed(voting, undefined).pipe(Effect.andThen(Deferred.await(proceed)))
            : Effect.void;
        const recovery = yield* Effect.forkChild(vps.service.recoverNow);
        yield* Deferred.await(voting);
        const requestedMove = yield* Effect.forkChild(
          vps.service.moveNow({ targetHostId: "dell" }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(recovery);
        const moved = yield* Fiber.join(requestedMove);
        expect(moved.migration.phase).toBe("completed");
        expect((yield* dell.service.getStatus).localRole).toBe("active");
      }),
    ),
  );

  it.effect(
    "recovers the lease before ready but replicates the first snapshot only after activation",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* Ref.set(imac.provider.state, portable("pending data"));
          const before = yield* Ref.get(imac.provider.captureCalls);
          const ready = yield* Deferred.make<void>();
          yield* imac.service.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );
          expect((yield* imac.service.getStatus).activeHostId).toBe("imac");
          expect(yield* Ref.get(imac.provider.captureCalls)).toBe(before);
          yield* Deferred.succeed(ready, undefined);
          yield* TestClock.adjust("0 millis");
          expect(yield* Ref.get(imac.provider.captureCalls)).toBeGreaterThan(before);
        }),
      ),
  );

  it.effect("reports a failing heartbeat, keeps renewing, and clears the error after repair", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        yield* Ref.set(imac.provider.failCapture, true);
        yield* imac.service.start;
        const firstLease = (yield* imac.service.getStatus).lease;
        expect((yield* imac.service.getStatus).heartbeatError).toContain("test capture failure");
        yield* TestClock.adjust("1.1 seconds");
        const renewed = yield* imac.service.getStatus;
        expect(renewed.activeHostId).toBe("imac");
        expect(renewed.lease?.expiresAt).not.toBe(firstLease?.expiresAt);
        yield* Ref.set(imac.provider.failCapture, false);
        yield* TestClock.adjust("100 millis");
        expect((yield* imac.service.getStatus).heartbeatError).toBeNull();
      }),
    ),
  );

  it.effect("replaces an older writer's higher sequence when the new writer reconnects", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "common state");
        for (const text of ["divergent one", "divergent two", "divergent three"]) {
          yield* Ref.set(imac.provider.state, portable(text));
          yield* imac.service.publishLocalState();
        }
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* cluster.byId("dell").service.heartbeatNow;
        cluster.network.blocked.add("imac");
        yield* TestClock.adjust("600 millis");

        yield* vps.service.recoverNow;
        yield* Ref.set(vps.provider.state, portable("new writer"));
        yield* vps.service.publishLocalState();
        cluster.network.blocked.delete("imac");
        yield* imac.service.heartbeatNow;
        yield* vps.service.heartbeatNow;

        expect(conversationText(yield* Ref.get(imac.provider.state))).toContain("new writer");
        yield* imac.service.heartbeatNow;
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain("divergent three");
      }),
    ),
  );

  it.effect("a minority partition cannot activate or keep writing", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* replicate(imac, "before partition");
        for (const lost of ["vps", "dell"]) cluster.network.blocked.add(lost);
        yield* imac.service.heartbeatNow;
        yield* TestClock.adjust("1.1 seconds");

        const minority = yield* imac.service.recoverNow.pipe(Effect.flip);
        expect(minority).toMatchObject({ code: "quorum_unavailable" });
        const write = yield* imac.service.publishLocalState().pipe(Effect.flip);
        expect(write).toMatchObject({ code: "not_active" });
        expect(yield* vps.service.getStatus).toMatchObject({ activeHostId: null });
      }),
    ),
  );

  it.effect("fences the local runtime when quorum renewal fails", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        expect(yield* Ref.get(imac.provider.mode)).toBe("active");
        for (const lost of ["vps", "dell"]) cluster.network.blocked.add(lost);
        yield* TestClock.adjust("600 millis");
        yield* imac.service.heartbeatNow;
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
        yield* TestClock.adjust("500 millis");
        const write = yield* imac.service.publishLocalState().pipe(Effect.flip);
        expect(write).toMatchObject({ code: "not_active" });
      }),
    ),
  );

  it.effect("stops serving by the skew deadline when a renewal vote is still in flight", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const original = (yield* imac.service.getStatus).lease;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        cluster.network.afterLeaseVote = () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
        yield* TestClock.adjust("850 millis");
        const heartbeat = yield* imac.service.heartbeatNow.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(yield* Ref.get(imac.provider.mode)).toBe("active");
        yield* TestClock.adjust("50 millis");
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(heartbeat);
        expect((yield* imac.service.getStatus).lease?.expiresAt).toBe(original?.expiresAt);
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
      }),
    ),
  );

  it.effect("a slow vote cannot fence a lease renewed by a second heartbeat", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        cluster.network.afterLeaseVote = () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
        yield* TestClock.adjust("850 millis");
        const first = yield* imac.service.heartbeatNow.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        delete cluster.network.afterLeaseVote;
        yield* TestClock.adjust("5 millis");
        yield* imac.service.heartbeatNow;
        const renewed = (yield* imac.service.getStatus).lease;
        yield* TestClock.adjust("50 millis");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        expect(yield* Ref.get(imac.provider.mode)).toBe("active");
        expect(yield* imac.service.getStatus).toMatchObject({
          localRole: "active",
          lease: renewed,
        });
      }),
    ),
  );

  it.effect("stops accepting renewals as soon as shutdown of the old lease begins", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const original = (yield* imac.service.getStatus).lease;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          imac.provider.beforeQuiesce,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        yield* TestClock.adjust("850 millis");
        cluster.network.blocked.add("vps");
        cluster.network.blocked.add("dell");
        const first = yield* imac.service.heartbeatNow.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        cluster.network.blocked.clear();
        const second = yield* imac.service.heartbeatNow.pipe(Effect.forkChild);
        yield* TestClock.adjust("1 millis");
        const during = yield* imac.service.getStatus;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(during.activeHostId).toBeNull();
        expect((yield* imac.service.getStatus).lease).toEqual(original);
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
      }),
    ),
  );

  it.effect("does not finish a handoff if activation crosses the local lease deadline", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const current = (yield* imac.service.getStatus).lease;
        if (!current) throw new Error("missing lease");
        const lease = { ...current, hostId: "vps", generation: current.generation + 1 };
        expect((yield* vps.service.peerWriteLease(lease)).accepted).toBe(true);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          vps.provider.beforeActivate,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        yield* TestClock.adjust("850 millis");
        const activating = yield* vps.service
          .peerActivate(
            {
              lease,
              expectedStateVersion: lease.stateVersion,
              migrationId: "slow-activation",
            },
            "imac",
          )
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("50 millis");
        yield* vps.service.heartbeatNow;
        yield* Deferred.succeed(release, undefined);
        const response = yield* Fiber.join(activating);
        expect(response._tag).toBe("Failure");
        expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
        expect((yield* vps.service.getStatus).activeHostId).toBeNull();
      }),
    ),
  );

  it.effect("keeps a membership change from promoting a host before its handoff finishes", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const current = (yield* imac.service.getStatus).lease;
        if (!current) throw new Error("missing lease");
        const lease = { ...current, hostId: "vps", generation: current.generation + 1 };
        expect((yield* vps.service.peerWriteLease(lease)).accepted).toBe(true);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          vps.provider.beforeActivate,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const activating = yield* vps.service
          .peerActivate(
            {
              lease,
              expectedStateVersion: lease.stateVersion,
              migrationId: "membership-activation",
            },
            "imac",
          )
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* vps.service.setMembership({ voters: ["imac", "vps", "dell"] });
        const midChange = yield* vps.service.getStatus;
        yield* Deferred.succeed(release, undefined);
        const response = yield* Fiber.join(activating);
        expect(yield* Ref.get(vps.provider.mode)).toBe("active");
        expect(midChange.activeHostId).toBeNull();
        expect(response._tag).toBe("Success");
        expect((yield* vps.service.getStatus).activeHostId).toBe("vps");
      }),
    ),
  );

  it.effect("keeps the runtime active when a new voter set supersedes startup recovery", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const original = cluster.byId("imac");
        yield* activateImac(cluster);
        const old = (yield* original.service.getStatus).lease;
        if (old === null) throw new Error("missing lease");
        const provider = yield* makeMemoryProvider();
        const layer = TessEntityServiceModule.layerWithConfig(
          serviceConfig("imac", original.stateDir),
        ).pipe(Layer.provide(cluster.transportLayer), Layer.provide(provider.layer));
        const context = yield* Layer.build(layer);
        const restarted = Context.get(context, TessEntityServiceModule.TessEntityService);
        cluster.network.services.set("imac", restarted);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          provider.beforeActivate,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const recovering = yield* restarted.recoverNow.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* restarted.setMembership({ voters: ["imac", "vps", "dell"] });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(recovering);
        const status = yield* restarted.getStatus;
        expect(status.lease?.generation).toBeGreaterThan(old.generation);
        expect(status.activeHostId).toBe("imac");
        expect(yield* Ref.get(provider.mode)).toBe("active");
        yield* restarted.recoverNow;
        expect(yield* Ref.get(provider.mode)).toBe("active");
      }),
    ),
  );

  it.effect("stops an expired holder when the clock crosses the cutoff during the heartbeat", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const base = yield* Clock.Clock;
        yield* TestClock.adjust("899 millis");
        let first = true;
        const ticking = {
          ...base,
          currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + (first ? 0 : 1),
          currentTimeMillis: Effect.map(base.currentTimeMillis, (ms) => {
            if (!first) return ms + 1;
            first = false;
            return ms;
          }),
        };
        yield* Effect.provideService(imac.service.heartbeatNow, Clock.Clock, ticking);
        expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
      }),
    ),
  );

  it.effect("rejects a delayed activation after the target fenced the pending lease", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const current = (yield* imac.service.getStatus).lease;
        if (!current) throw new Error("missing lease");
        const lease = { ...current, hostId: "vps", generation: current.generation + 1 };
        expect((yield* vps.service.peerWriteLease(lease)).accepted).toBe(true);
        yield* TestClock.adjust("900 millis");
        yield* vps.service.heartbeatNow;
        const result = yield* vps.service
          .peerActivate(
            {
              lease,
              expectedStateVersion: lease.stateVersion,
              migrationId: "delayed-move",
            },
            "imac",
          )
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
        expect(yield* vps.service.getStatus).toMatchObject({
          localRole: "inactive",
          activeHostId: null,
        });
        const extended = {
          ...lease,
          expiresAt: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 1_000),
          ),
        };
        expect((yield* vps.service.peerWriteLease(extended)).accepted).toBe(true);
        const late = yield* vps.service
          .peerActivate(
            {
              lease: extended,
              expectedStateVersion: extended.stateVersion,
              migrationId: "late-retry",
            },
            "imac",
          )
          .pipe(Effect.result);
        expect(late._tag).toBe("Failure");
        expect(yield* Ref.get(vps.provider.mode)).toBe("standby");
      }),
    ),
  );

  it.effect("does not renew a fenced generation when the other voters return", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const original = (yield* imac.service.getStatus).lease;
        cluster.network.blocked.add("vps");
        cluster.network.blocked.add("dell");
        yield* TestClock.adjust("600 millis");
        yield* imac.service.heartbeatNow;
        cluster.network.blocked.clear();
        yield* imac.service.heartbeatNow;
        yield* TestClock.adjust("150 millis");
        yield* imac.service.heartbeatNow;
        expect((yield* imac.service.getStatus).lease?.expiresAt).toBe(original?.expiresAt);
        yield* TestClock.adjust("300 millis");
        const recovered = yield* imac.service.recoverNow;
        expect(recovered).toMatchObject({ localRole: "active", lease: { generation: 3 } });
      }),
    ),
  );

  it.effect(
    "merges unreplicated divergent state back exactly once when a newer generation fences it",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          const vps = cluster.byId("vps");
          yield* activateImac(cluster);
          yield* replicate(imac, "committed before the crash");
          yield* Ref.set(imac.provider.state, portable("uncommitted local write"));
          yield* imac.service.publishLocalState();
          expect((yield* imac.service.getLog).changes.map((change) => change.sequence)).toEqual([
            1, 2,
          ]);
          yield* TestClock.adjust("500 millis");
          yield* vps.service.heartbeatNow;
          yield* cluster.byId("dell").service.heartbeatNow;
          yield* TestClock.adjust("600 millis");

          const recovered = yield* vps.service.recoverNow;
          expect(recovered.lease?.generation).toBe(3);
          yield* Ref.set(vps.provider.state, portable("recovered committed write"));
          const recoveredChange = yield* vps.service.publishLocalState();
          expect(recoveredChange).toMatchObject({ sequence: 2, generation: 3 });
          yield* imac.service.peerAppendChanges([recoveredChange]);
          expect((yield* imac.service.getLog).changes.map((change) => change.generation)).toEqual([
            2, 3,
          ]);
          expect(conversationText(yield* Ref.get(imac.provider.state))).toContain(
            "recovered committed write",
          );

          if (recovered.lease === null) throw new Error("missing recovery lease");
          cluster.network.blocked.add("vps");
          const accepted = yield* imac.service.peerWriteLease(recovered.lease);
          expect(accepted.accepted).toBe(true);
          expect((yield* imac.service.getLog).changes.map((change) => change.sequence)).toEqual([
            1, 2,
          ]);
          expect(conversationText(yield* Ref.get(imac.provider.state))).not.toContain(
            "uncommitted local write",
          );

          // The first bring-back attempt cannot reach the box, so the divergent branch stays
          // quarantined locally. Once the route returns, the active host merges and republishes it.
          cluster.network.blocked.delete("vps");
          yield* imac.service.heartbeatNow;
          const mergedOnBox = yield* Ref.get(vps.provider.state);
          expect(conversationText(mergedOnBox)).toContain("recovered committed write");
          expect(conversationText(mergedOnBox)).toContain("uncommitted local write");
          expect(conversationOccurrences(mergedOnBox, "uncommitted local write")).toBe(1);

          yield* vps.service.heartbeatNow;
          const mergedBackHome = yield* Ref.get(imac.provider.state);
          expect(conversationText(mergedBackHome)).toContain("recovered committed write");
          expect(conversationText(mergedBackHome)).toContain("uncommitted local write");
          expect(conversationOccurrences(mergedBackHome, "uncommitted local write")).toBe(1);
        }),
      ),
  );

  it.effect("ships active state changes during heartbeat replication", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        yield* Ref.set(imac.provider.state, portable("heartbeat memory"));
        yield* imac.service.heartbeatNow;
        expect(conversationText(yield* Ref.get(vps.provider.state))).toContain("heartbeat memory");
        const log = yield* imac.service.getLog;
        expect(log.changes.some((change) => change.sequence === 1 && change.generation === 2)).toBe(
          true,
        );
      }),
    ),
  );

  it.effect("renews a live lease through quorum instead of letting ownership expire", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        const original = yield* imac.service.getStatus;
        expect(original.lease?.generation).toBe(2);
        yield* TestClock.adjust("600 millis");
        yield* imac.service.heartbeatNow;
        const renewed = yield* imac.service.getStatus;
        expect(renewed.lease?.generation).toBe(2);
        expect(renewed.lease?.expiresAt).not.toBe(original.lease?.expiresAt);
        yield* TestClock.adjust("500 millis");
        const change = yield* imac.service.publishLocalState();
        expect(change.generation).toBe(2);
      }),
    ),
  );

  it.effect("replicates a pin through quorum and keeps failover pinned until unpinning", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        const dell = cluster.byId("dell");
        yield* activateImac(cluster);
        yield* imac.service.setPin({ hostId: "imac", reason: "stay home" });
        expect((yield* vps.service.getStatus).pin).toMatchObject({ hostId: "imac", revision: 1 });
        yield* TestClock.adjust("500 millis");
        yield* vps.service.heartbeatNow;
        yield* dell.service.heartbeatNow;

        cluster.network.services.delete("imac");
        yield* TestClock.adjust("600 millis");
        const pinned = yield* vps.service.recoverNow.pipe(Effect.flip);
        expect(pinned).toMatchObject({ code: "pinned" });

        yield* vps.service.setPin({ hostId: null, reason: "the iMac is gone" });
        const recovered = yield* vps.service.recoverNow;
        expect(recovered).toMatchObject({ activeHostId: "vps", localRole: "active" });
        expect(recovered.pin).toMatchObject({ hostId: null, revision: 2 });
      }),
    ),
  );

  it.effect("rejects a conflicting same-generation owner at a shared voter", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const status = yield* imac.service.getStatus;
        if (status.lease === null) throw new Error("missing active lease");
        const conflict = {
          ...status.lease,
          hostId: "dell",
          voters: ["dell", "vps"],
        };
        const response = yield* vps.service.peerWriteLease(conflict);
        expect(response.accepted).toBe(false);
        expect(response.reason).toContain("conflicting generation");
        expect(yield* vps.service.getStatus).toMatchObject({ activeHostId: "imac" });
      }),
    ),
  );

  it.effect("pinning blocks another target and unpinning restores movement", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        yield* activateImac(cluster);
        yield* imac.service.setPin({ hostId: "imac", reason: "stay home" });
        const refused = yield* imac.service.moveNow({ targetHostId: "vps" }).pipe(Effect.flip);
        expect(refused).toMatchObject({ code: "pinned" });
        yield* imac.service.setPin({ hostId: null });
        const moved = yield* imac.service.moveNow({ targetHostId: "vps" });
        expect(moved.status.activeHostId).toBe("vps");
      }),
    ),
  );

  it.effect("changes voter membership through overlapping old and new quorums", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const vps = cluster.byId("vps");
        yield* activateImac(cluster);
        const changed = yield* imac.service.setMembership({
          voters: ["imac", "vps"],
          reason: "retire the Dell from voting",
        });
        expect(changed.membership).toMatchObject({ epoch: 2, voters: ["imac", "vps"] });
        expect((yield* vps.service.getStatus).membership).toMatchObject({
          epoch: 2,
          voters: ["imac", "vps"],
        });
        const staleLease = (yield* imac.service.getStatus).lease;
        if (staleLease === null) throw new Error("missing lease");
        const rejected = yield* vps.service.peerWriteLease({
          ...staleLease,
          membershipEpoch: 0,
        });
        expect(rejected.accepted).toBe(false);
        expect(rejected.reason).toContain("stale membership epoch");
      }),
    ),
  );

  it.effect("moves off sustained load only when no reply is active", () => {
    const resources = Object.fromEntries(
      ["imac", "vps", "dell"].map((id) => [
        id,
        {
          cpuPercent: id === "imac" ? 96 : 8,
          memoryPercent: 20,
          load1: id === "imac" ? 12 : 0.4,
          load5: 1,
          load15: 1,
          cpuCount: 4,
          sampledAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
    ) as Record<string, import("@t3tools/contracts").TessEntityResourceUsage>;
    const activeReply = { value: true };
    return withCluster(
      (cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* cluster.byId("vps").service.heartbeatNow;
          yield* cluster.byId("dell").service.heartbeatNow;
          yield* imac.service.heartbeatNow;
          yield* TestClock.adjust("400 millis");
          yield* imac.service.heartbeatNow;
          expect((yield* imac.service.getStatus).activeHostId).toBe("imac");

          activeReply.value = false;
          yield* imac.service.heartbeatNow;
          yield* TestClock.adjust("400 millis");
          yield* imac.service.heartbeatNow;
          expect((yield* imac.service.getStatus).activeHostId).not.toBe("imac");
        }),
      { resources, activeReply },
    );
  });

  it.effect("reading getStatus does not publish follow or status events to subscribers", () =>
    withCluster((cluster) =>
      Effect.gen(function* () {
        const imac = cluster.byId("imac");
        const received = yield* Ref.make<ReadonlyArray<string>>([]);
        const subscriberReady = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          Stream.runForEach(imac.service.events, (event) =>
            Ref.update(received, (items) => [...items, event.type]),
          ),
        );
        // Yield so the PubSub subscription attaches before reading status.
        yield* Effect.yieldNow;
        yield* Deferred.succeed(subscriberReady, undefined);
        yield* imac.service.getStatus;
        yield* imac.service.getStatus;
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        expect(yield* Ref.get(received)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "completes local lease fencing and recovery before activation without waiting on unreachable peers",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          const ready = yield* Deferred.make<void>();
          const heartbeatStarted = yield* Deferred.make<void>();
          const releaseHeartbeat = yield* Deferred.make<void>();
          const peerHeartbeats = yield* Ref.make(0);
          cluster.network.beforeHeartbeat = (_targetHostId, senderHostId) =>
            senderHostId === "imac"
              ? Ref.update(peerHeartbeats, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(heartbeatStarted, undefined)),
                  Effect.andThen(Deferred.await(releaseHeartbeat)),
                )
              : Effect.void;

          // start must not block on remote peer heartbeat delivery while ServerActivation is pending.
          yield* imac.service.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );
          expect((yield* imac.service.getStatus).activeHostId).toBe("imac");
          expect(yield* Ref.get(peerHeartbeats)).toBe(0);

          yield* Deferred.succeed(ready, undefined);
          yield* TestClock.adjust("0 millis");
          yield* Deferred.await(heartbeatStarted);
          expect(yield* Ref.get(peerHeartbeats)).toBeGreaterThan(0);
          yield* Deferred.succeed(releaseHeartbeat, undefined);
        }),
      ),
  );

  it.effect(
    "renews on restart in the renewal window when authoritative voters are initially unprobed",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const original = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* replicate(original, "state before unprobed restart");
          const before = yield* original.service.getStatus;
          if (before.lease === null) throw new Error("missing lease");

          // Advance into the renewal window (<= 50% remaining, > 100ms skew margin).
          yield* TestClock.adjust("600 millis");
          cluster.network.services.delete("imac");

          const provider = yield* makeMemoryProvider();
          const layer = TessEntityServiceModule.layerWithConfig(
            serviceConfig("imac", original.stateDir),
          ).pipe(Layer.provide(cluster.transportLayer), Layer.provide(provider.layer));
          const context = yield* Layer.build(layer);
          const restarted = Context.get(context, TessEntityServiceModule.TessEntityService);
          cluster.network.services.set("imac", restarted);

          for (const peerId of ["vps", "dell"]) {
            yield* restarted.registerHost({
              ...host(peerId),
              lastSeenAt: null,
              reachable: false,
            });
          }
          expect(
            (yield* restarted.listHosts)
              .filter((entry) => entry.hostId !== "imac")
              .every((entry) => entry.reachable === false),
          ).toBe(true);

          const leaseVotes = yield* Ref.make<ReadonlyArray<string>>([]);
          const peerHeartbeats = yield* Ref.make(0);
          cluster.network.afterLeaseVote = (voterHostId, leaseOwnerId) =>
            leaseOwnerId === "imac"
              ? Ref.update(leaseVotes, (voters) => [...voters, voterHostId])
              : Effect.void;
          cluster.network.beforeHeartbeat = (_targetHostId, senderHostId) =>
            senderHostId === "imac"
              ? Ref.update(peerHeartbeats, (count) => count + 1)
              : Effect.void;

          const ready = yield* Deferred.make<void>();
          yield* restarted.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );

          const status = yield* restarted.getStatus;
          expect(yield* Ref.get(leaseVotes)).toEqual(expect.arrayContaining(["vps", "dell"]));
          expect(status).toMatchObject({ activeHostId: "imac", localRole: "active" });
          expect(status.lease?.generation).toBe(before.lease.generation);
          expect(status.lease?.voters).toEqual(expect.arrayContaining(["imac", "vps", "dell"]));
          expect(Date.parse(status.lease!.expiresAt)).toBeGreaterThan(
            Date.parse(before.lease.expiresAt),
          );
          expect(yield* Ref.get(provider.mode)).toBe("active");
          expect(yield* Ref.get(peerHeartbeats)).toBe(0);
          yield* Ref.set(provider.state, portable("write after unprobed renewal"));
          const change = yield* restarted.publishLocalState();
          expect(change.generation).toBe(before.lease.generation);
        }),
      ),
  );

  it.effect(
    "keeps renewing a pending-activation holder past lease expiry without duplicating loops or early fanout",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          const firstLease = (yield* imac.service.getStatus).lease;
          if (firstLease === null) throw new Error("missing lease");

          yield* Ref.set(imac.provider.state, portable("deferred snapshot"));
          const beforeCapture = yield* Ref.get(imac.provider.captureCalls);
          const peerHeartbeats = yield* Ref.make(0);
          cluster.network.beforeHeartbeat = (_targetHostId, senderHostId) =>
            senderHostId === "imac"
              ? Ref.update(peerHeartbeats, (count) => count + 1)
              : Effect.void;

          const ready = yield* Deferred.make<void>();
          yield* imac.service.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );

          // Hold ServerActivation well past the original 1000ms lease expiry.
          yield* TestClock.adjust("600 millis");
          yield* TestClock.adjust("600 millis");

          const status = yield* imac.service.getStatus;
          expect(status).toMatchObject({ activeHostId: "imac", localRole: "active" });
          expect(Date.parse(status.lease!.expiresAt)).toBeGreaterThan(
            Date.parse(firstLease.expiresAt),
          );
          expect(Date.parse(status.lease!.expiresAt)).toBeGreaterThan(1_200);
          expect(yield* Ref.get(imac.provider.mode)).toBe("active");
          expect(yield* Ref.get(peerHeartbeats)).toBe(0);
          expect(yield* Ref.get(imac.provider.captureCalls)).toBe(beforeCapture);

          const published = yield* imac.service.publishLocalState();
          expect(published.generation).toBe(firstLease.generation);
          const afterPublishCapture = yield* Ref.get(imac.provider.captureCalls);

          yield* Deferred.succeed(ready, undefined);
          yield* TestClock.adjust("0 millis");
          expect(yield* Ref.get(peerHeartbeats)).toBe(2);
          expect(yield* Ref.get(imac.provider.captureCalls)).toBeGreaterThan(afterPublishCapture);

          // After activation, only one control loop should tick every 100ms (2 ticks * 2 peers = 4).
          yield* Ref.set(peerHeartbeats, 0);
          yield* TestClock.adjust("250 millis");
          expect(yield* Ref.get(peerHeartbeats)).toBe(4);
        }),
      ),
  );

  it.effect(
    "fences a pending-activation holder when quorum is lost and keeps it unable to write",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const imac = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* replicate(imac, "state before quorum loss");

          const ready = yield* Deferred.make<void>();
          yield* imac.service.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );
          cluster.network.blocked.add("vps");
          cluster.network.blocked.add("dell");

          // Advance into the renewal window while ServerActivation remains pending.
          yield* TestClock.adjust("600 millis");
          expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
          expect(yield* imac.service.getStatus).toMatchObject({
            activeHostId: null,
            localRole: "standby",
          });
          expect(yield* imac.service.publishLocalState().pipe(Effect.flip)).toMatchObject({
            code: "not_active",
          });

          // recoverNow must not reactivate the fenced generation before expiry.
          yield* imac.service.recoverNow.pipe(Effect.ignore);
          expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
          expect(yield* imac.service.publishLocalState().pipe(Effect.flip)).toMatchObject({
            code: "not_active",
          });

          // Past nominal expiry, the holder stays fenced and unable to write.
          yield* TestClock.adjust("600 millis");
          expect(yield* Ref.get(imac.provider.mode)).toBe("standby");
          expect(yield* imac.service.getStatus).toMatchObject({
            activeHostId: null,
            localRole: "standby",
          });
          expect(yield* imac.service.publishLocalState().pipe(Effect.flip)).toMatchObject({
            code: "not_active",
          });
        }),
      ),
  );

  it.effect(
    "does not reactivate a generation fenced during restart when recoverNow or activation runs",
    () =>
      withCluster((cluster) =>
        Effect.gen(function* () {
          const original = cluster.byId("imac");
          yield* activateImac(cluster);
          yield* TestClock.adjust("600 millis");
          cluster.network.services.delete("imac");
          cluster.network.blocked.add("vps");
          cluster.network.blocked.add("dell");

          const provider = yield* makeMemoryProvider();
          const layer = TessEntityServiceModule.layerWithConfig(
            serviceConfig("imac", original.stateDir),
          ).pipe(Layer.provide(cluster.transportLayer), Layer.provide(provider.layer));
          const context = yield* Layer.build(layer);
          const restarted = Context.get(context, TessEntityServiceModule.TessEntityService);
          cluster.network.services.set("imac", restarted);

          for (const peerId of ["vps", "dell"]) {
            yield* restarted.registerHost({
              ...host(peerId),
              lastSeenAt: null,
              reachable: false,
            });
          }

          const ready = yield* Deferred.make<void>();
          yield* restarted.start.pipe(
            Effect.provideService(ServerActivation, Deferred.await(ready)),
          );
          expect(yield* Ref.get(provider.mode)).toBe("standby");
          expect(yield* restarted.getStatus).toMatchObject({
            activeHostId: null,
            localRole: "standby",
          });
          expect(yield* restarted.publishLocalState().pipe(Effect.flip)).toMatchObject({
            code: "not_active",
          });

          // Even if peers return and activation resolves before nominal expiry, the fenced generation stays fenced.
          cluster.network.blocked.clear();
          yield* Deferred.succeed(ready, undefined);
          yield* TestClock.adjust("0 millis");
          expect(yield* Ref.get(provider.mode)).toBe("standby");
          expect(yield* restarted.getStatus).toMatchObject({
            activeHostId: null,
            localRole: "standby",
          });
          expect(yield* restarted.publishLocalState().pipe(Effect.flip)).toMatchObject({
            code: "not_active",
          });
        }),
      ),
  );
});
