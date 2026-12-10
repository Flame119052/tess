import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- caller-attestation tests need real P-256 keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type IdentityEnrolledDevice,
  type IdentityVerificationResult,
  type IdentityVerificationStatus,
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  ThreadId,
  type TessRuntimeSessionEvent,
  type TessNotificationEvent,
  TESS_CALLER_DEVICES_GRANT_PATH,
  TESS_CALLER_DEVICES_PATH,
  TESS_CALLER_DEVICES_REVOKE_PATH,
  TessCallerDeviceState,
  type TessCallingDeviceCapabilities,
  type TessRuntimeStreamEvent,
  type TessTraceMessage,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { ServerSettings as ContractServerSettings } from "@t3tools/contracts";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";

import {
  callerDeviceHasOperation,
  chooseTessCallerDeviceRoute,
} from "@t3tools/shared/tessCallerDevice";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessMindService from "./mind/TessMindService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessEntityAuthService from "./entity/TessEntityAuthService.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import { layerTessRuntimeTestSupport, makeTessRuntimeTestSupport } from "./testSupport.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSpeakerIdentityPolicy from "./TessSpeakerIdentityPolicy.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";
import * as TessCallerDeviceBridge from "./TessCallerDeviceBridge.ts";
import * as TessCallerDevicesHttp from "./callerDevices/http.ts";
import * as TessCallerDeviceGrants from "./callerDevices/TessCallerDeviceGrants.ts";
import * as TessCallerDeviceRemote from "./callerDevices/TessCallerDeviceRemote.ts";
import * as TessDeviceToolRouter from "./callerDevices/TessDeviceToolRouter.ts";
import * as TessLocalDevices from "./callerDevices/TessLocalDevices.ts";

type Chunk = TessModelClient.TessModelStreamChunk;
type Step = Stream.Stream<Chunk>;
type Requests = Ref.Ref<ReadonlyArray<TessModelClient.TessModelChatRequest>>;

const text = (value: string): Chunk => ({ type: "text_delta", text: value });
const finish: Chunk = { type: "finish", finishReason: "stop" };

const toolCall = (input: {
  readonly id: string;
  readonly name: string;
  readonly args: string;
}): Chunk => ({
  type: "tool_call_delta",
  index: 0,
  id: input.id,
  name: input.name,
  argumentsDelta: input.args,
});

const step = (...chunks: ReadonlyArray<Chunk>): Step => Stream.fromIterable(chunks);

/** A model whose every call plays the next scripted step, recording what it was sent. */
const layerModel = (steps: ReadonlyArray<Step>, requests: Requests) =>
  Layer.effect(
    TessModelClient.TessModelClient,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(steps);
      return TessModelClient.TessModelClient.of({
        streamChat: (request) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Ref.update(requests, (seen) => [...seen, request]);
              const pending = yield* Ref.get(remaining);
              yield* Ref.set(remaining, pending.slice(1));
              return pending[0] ?? Stream.empty;
            }),
          ),
      });
    }),
  );

interface FakeCli {
  readonly driver: TessSubscriptionAdapter.TessSubscriptionDriver;
  readonly opened: Ref.Ref<ReadonlyArray<TessSubscriptionAdapter.TessSubscriptionSessionRequest>>;
  readonly spoken: Ref.Ref<ReadonlyArray<string>>;
  readonly closed: Ref.Ref<number>;
}

/** The owner's connected CLI, faked: it records what it was told and streams a scripted reply. */
const makeFakeCli = (options?: {
  readonly chunks?: ReadonlyArray<Chunk>;
}): Effect.Effect<FakeCli> =>
  Effect.gen(function* () {
    const opened = yield* Ref.make<
      ReadonlyArray<TessSubscriptionAdapter.TessSubscriptionSessionRequest>
    >([]);
    const spoken = yield* Ref.make<ReadonlyArray<string>>([]);
    const closed = yield* Ref.make(0);
    const chunks = options?.chunks ?? [text("It's "), text("quarter past three."), finish];
    const driver: TessSubscriptionAdapter.TessSubscriptionDriver = {
      describe: ({ providerInstanceId }) =>
        Effect.succeed({
          instanceId: providerInstanceId,
          driverKind: "claude",
          enabled: true,
          modelIds: ["claude-sonnet-4", "claude-haiku-5-5"],
        }),
      openSession: (request) =>
        Effect.gen(function* () {
          yield* Ref.update(opened, (seen) => [...seen, request]);
          return {
            stream: ({ text: said }) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Ref.update(spoken, (seen) => [...seen, said]);
                  return Stream.fromIterable(chunks);
                }),
              ),
            close: Ref.update(closed, (count) => count + 1),
          };
        }),
    };
    return { driver, opened, spoken, closed };
  });

const unavailableIdentityStatus: IdentityVerificationStatus = {
  supported: false,
  platform: "darwin",
  helperAvailable: false,
  enrolled: false,
  cameraPermission: "unknown",
  cameraAvailable: false,
  touchIdAvailable: false,
  modelAvailable: false,
  settings: { similarityThreshold: 0.68, touchIdFallbackEnabled: true },
  lockedUntil: null,
};

const unavailableIdentity = IdentityVerification.IdentityVerificationService.of({
  deviceIdentity: Effect.succeed({
    deviceId: "unavailable-device",
    algorithm: "ES256",
    publicKey: "unavailable-public-key",
    keyStorage: "software_file",
  }),
  status: Effect.succeed(unavailableIdentityStatus),
  enroll: () => Effect.succeed({ status: unavailableIdentityStatus, enrolled: false }),
  verify: (input) =>
    Effect.succeed({
      verified: false,
      requestId: input.requestId ?? "identity-request-unavailable",
      reason: "helper_unavailable",
    }),
  reset: Effect.succeed({ status: unavailableIdentityStatus, reset: false }),
  cancel: (input) => Effect.succeed({ requestId: input.requestId, cancelled: false }),
  subscribe: Effect.succeed(Stream.empty),
  subscribeEvents: Effect.succeed(Stream.empty),
  consumeAttestation: () => Effect.succeed(false),
  enrolledDevices: Effect.succeed([]),
  enrollDevice: (input) =>
    Effect.succeed({
      deviceId: input.deviceId,
      ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
      label: input.label,
      algorithm: "ES256" as const,
      publicKey: input.publicKey,
      keyStorage: input.keyStorage,
      enrolledAt: "2026-12-03T00:00:00.000Z",
      source: input.source,
      operations: [...input.operations],
    }),
  removeEnrolledDevice: () => Effect.succeed(false),
  signDevicePayload: () =>
    Effect.succeed({ deviceId: "fake-device", publicKey: "fake-key", signature: "fake-signature" }),
});

const readyIdentityStatus: IdentityVerificationStatus = {
  ...unavailableIdentityStatus,
  supported: true,
  helperAvailable: true,
  enrolled: true,
  cameraPermission: "authorized",
  cameraAvailable: true,
  touchIdAvailable: true,
  modelAvailable: true,
};

interface FakeIdentityOptions {
  readonly failureReason?: Extract<
    IdentityVerificationResult,
    { readonly verified: false }
  >["reason"];
  readonly touchIdFailureReason?: Extract<
    IdentityVerificationResult,
    { readonly verified: false }
  >["reason"];
  readonly touchIdAvailable?: boolean;
  readonly consumeResult?: boolean;
  readonly expired?: boolean;
  readonly holdVerification?: Deferred.Deferred<void>;
  readonly enrolledDevicesRef?: Ref.Ref<ReadonlyArray<IdentityEnrolledDevice>>;
}

/** A ready identity capability whose verification and consumption are deterministic test fixtures. */
const makeFakeIdentity = (options: FakeIdentityOptions = {}) =>
  Effect.gen(function* () {
    const verifyInputs = yield* Ref.make<
      ReadonlyArray<{
        readonly requestId?: string;
        readonly action: string;
        readonly challenge?: "none" | "blink" | "turn_head";
        readonly preferTouchId?: boolean;
        readonly allowTouchIdFallback?: boolean;
      }>
    >([]);
    const consumedActions = yield* Ref.make<ReadonlyArray<string>>([]);
    const enrolledDevicesRef =
      options.enrolledDevicesRef ?? (yield* Ref.make<ReadonlyArray<IdentityEnrolledDevice>>([]));
    const service = IdentityVerification.IdentityVerificationService.of({
      deviceIdentity: Effect.succeed({
        deviceId: "fake-identity-device",
        algorithm: "ES256",
        publicKey: "fake-identity-public-key",
        keyStorage: "software_file",
      }),
      status: Effect.succeed({
        ...readyIdentityStatus,
        touchIdAvailable: options.touchIdAvailable ?? readyIdentityStatus.touchIdAvailable,
      }),
      enroll: () => Effect.succeed({ status: readyIdentityStatus, enrolled: true }),
      verify: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(verifyInputs, (seen) => [
            ...seen,
            {
              ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
              action: input.action,
              ...(input.challenge !== undefined ? { challenge: input.challenge } : {}),
              ...(input.preferTouchId !== undefined ? { preferTouchId: input.preferTouchId } : {}),
              ...(input.allowTouchIdFallback !== undefined
                ? { allowTouchIdFallback: input.allowTouchIdFallback }
                : {}),
            },
          ]);
          if (options.holdVerification !== undefined) {
            yield* Deferred.await(options.holdVerification);
          }
          const requestId = input.requestId ?? "identity-request-test";
          const touchIdRequested = input.preferTouchId === true;
          const failureReason = touchIdRequested
            ? options.touchIdFailureReason
            : options.failureReason;
          if (failureReason !== undefined) {
            return {
              verified: false as const,
              requestId,
              reason: failureReason,
            };
          }
          return {
            verified: true as const,
            requestId,
            attestationId: `attestation-${requestId}`,
            method: touchIdRequested ? ("touchid" as const) : ("face" as const),
            action: input.action,
            nonce: "nonce-test",
            confidence: 0.91,
            verifiedAt: "2026-12-03T00:00:00.000Z",
            expiresAt:
              options.expired === true ? "1970-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z",
            signature: "signature-test",
          };
        }),
      reset: Effect.succeed({ status: readyIdentityStatus, reset: true }),
      cancel: (input) => Effect.succeed({ requestId: input.requestId, cancelled: true }),
      subscribe: Effect.succeed(Stream.empty),
      subscribeEvents: Effect.succeed(Stream.empty),
      consumeAttestation: (_attestation, expected) =>
        Ref.update(consumedActions, (seen) => [...seen, expected.action]).pipe(
          Effect.as(options.consumeResult ?? true),
        ),
      enrolledDevices: Ref.get(enrolledDevicesRef),
      enrollDevice: (input) =>
        Effect.succeed({
          deviceId: input.deviceId,
          ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
          label: input.label,
          algorithm: "ES256" as const,
          publicKey: input.publicKey,
          keyStorage: input.keyStorage,
          enrolledAt: "2026-12-03T00:00:00.000Z",
          source: input.source,
          operations: [...input.operations],
        }),
      removeEnrolledDevice: () => Effect.succeed(false),
      signDevicePayload: () =>
        Effect.succeed({
          deviceId: "fake-device",
          publicKey: "fake-key",
          signature: "fake-signature",
        }),
    });
    return { service, verifyInputs, consumedActions };
  });

const subscriptionSettings = {
  providerMode: "subscription-cli",
  subscriptionProviderInstanceId: "claude-main",
  subscriptionModel: "claude-sonnet-4",
};

const destructiveTool: TessToolRegistry.TessToolDefinition = {
  name: "delete_thread",
  description: "Permanently deletes a thread.",
  parameters: {
    type: "object",
    properties: { threadId: { type: "string" } },
    required: ["threadId"],
    additionalProperties: false,
  },
  riskLevel: "destructive",
  confirmationAssurance: "voiceFaceTouchId",
  describeConfirmation: (args) => `Delete thread ${String(args.threadId)} permanently?`,
  execute: (args) =>
    Effect.succeed({ output: JSON.stringify({ deleted: true, threadId: args.threadId }) }),
};

const threadEntries = [
  { id: ThreadId.make("thread-1"), projectId: ProjectId.make("project-1"), title: "Tess runtime" },
] as unknown as ReadonlyArray<ActiveThreadListEntry>;

const threadSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 1,
  archivedThreads: [],
  threads: [
    {
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Tess runtime",
      status: "running",
      activeRunId: "run-1",
      branch: "feat/tess-agent-runtime",
      updatedAt: DateTime.makeUnsafe(0),
      lastError: null,
      archivedAt: null,
    },
  ],
} as unknown as OrchestrationV2ThreadShellSnapshot;

/** The real registry, over mocked thread and project services, for a tool that reads them. */
const layerThreadTools = TessToolRegistry.layer.pipe(
  Layer.provide(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed(threadEntries),
      getShellSnapshot: () => Effect.succeed(threadSnapshot),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.succeed([
          { id: ProjectId.make("project-1"), title: "Tess" },
        ] as unknown as ReadonlyArray<never>),
    }),
  ),
  Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
);

const FIFTEEN_MINUTES = 900_000;
const GRACE = 25_000;

const lifecycleConfig = {
  inactivityTimeoutMs: FIFTEEN_MINUTES,
  endPromptGraceMs: GRACE,
};

interface RuntimeOptions {
  readonly steps: ReadonlyArray<Step>;
  readonly tracesPath: string;
  readonly archiveDirectory: string;
  readonly tools?: ReadonlyArray<TessToolRegistry.TessToolDefinition>;
  readonly enabled?: boolean;
  readonly registryLayer?: Layer.Layer<TessToolRegistry.TessToolRegistry>;
  /** Settings beyond the model and base URL a test needs, such as subscription mode. */
  readonly settings?: Record<string, unknown>;
  /** Root server settings outside `tessRuntime`, such as the owner's preferred name. */
  readonly serverSettings?: DeepPartial<ContractServerSettings>;
  /** The official-CLI driver subscription mode runs through; a fake in every test. */
  readonly driver?: TessSubscriptionAdapter.TessSubscriptionDriver;
  readonly supportLayer?: typeof layerTessRuntimeTestSupport;
  readonly mind?: Partial<TessMindService.TessMindService["Service"]>;
  /** Identity capability; unavailable by default, so biometric layers fail closed in tests. */
  readonly identity?: IdentityVerification.IdentityVerificationService["Service"];
  /** Entity fallback-auth capability; absent unless a test provides its isolated service. */
  readonly fallbackAuth?: TessEntityAuthService.TessEntityAuthService["Service"];
  /** Owner-speaker result returned by the small plug-in boundary; unavailable unless named. */
  readonly speakerMatch?: "matched" | "mismatched" | "unavailable";
  /** Caller-device routing (router and bridge); absent unless a test wires a calling computer. */
  readonly deviceLayer?: Layer.Layer<
    TessDeviceToolRouter.TessDeviceToolRouter | TessCallerDeviceBridge.TessCallerDeviceBridge
  >;
  /** Brain resolution the runtime applies before deciding whether subscription mode is configured. */
  readonly brainLayer?: Layer.Layer<TessBrainService.TessBrainService>;
}

/** A driver that would reach a real CLI; tests that do not name one must never call it. */
const unavailableDriver: TessSubscriptionAdapter.TessSubscriptionDriver = {
  describe: () =>
    Effect.fail(
      new TessSubscriptionAdapter.TessSubscriptionError({
        code: "not_configured",
        detail: "no provider instance is connected",
      }),
    ),
  openSession: () =>
    Effect.fail(
      new TessSubscriptionAdapter.TessSubscriptionError({
        code: "not_configured",
        detail: "no provider instance is connected",
      }),
    ),
};

const layerRuntime = (options: RuntimeOptions, requests: Requests) =>
  TessRuntimeService.layer.pipe(
    Layer.provide(layerModel(options.steps, requests)),
    Layer.provide(
      options.registryLayer ??
        TessToolRegistry.layerWithTools(
          options.tools ?? [TessToolRegistry.makeGetCurrentTimeTool()],
        ),
    ),
    Layer.provide(TessTraceRecorder.layerWithPath(options.tracesPath)),
    Layer.provideMerge(TessSessionArchiveService.layerWithDirectory(options.archiveDirectory)),
    Layer.provide(TessSessionLifecycle.layerWithConfig(Effect.succeed(lifecycleConfig))),
    Layer.provide(TessSubscriptionAdapter.layerWithDriver(options.driver ?? unavailableDriver)),
    Layer.provideMerge(options.brainLayer ?? TessBrainService.layerTest),
    Layer.provide(
      Layer.succeed(TessSpeakerIdentityPolicy.TessSpeakerIdentityPolicy, {
        evaluate: (input) =>
          Effect.succeed({
            heard: input.heard,
            speakerMatch: options.speakerMatch ?? "unavailable",
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        IdentityVerification.IdentityVerificationService,
        options.identity ?? unavailableIdentity,
      ),
    ),
    Layer.provide(options.deviceLayer ?? Layer.mock(TessDeviceToolRouter.TessDeviceToolRouter)({})),
    Layer.provide(
      options.fallbackAuth === undefined
        ? Layer.empty
        : Layer.succeed(TessEntityAuthService.TessEntityAuthService, options.fallbackAuth),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        ...options.serverSettings,
        tessRuntime: {
          enabled: options.enabled ?? true,
          providerMode: "openai-compatible",
          baseUrl: "https://api.test/v1",
          model: "test-model",
          ...options.settings,
        } as never,
      }),
    ),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
    Layer.provide(options.supportLayer ?? layerTessRuntimeTestSupport),
    Layer.provide(
      options.mind ? Layer.mock(TessMindService.TessMindService)(options.mind) : Layer.empty,
    ),
  );

interface RuntimeFixture {
  readonly runtime: TessRuntimeService.TessRuntimeService["Service"];
  readonly archives: TessSessionArchiveService.TessSessionArchiveService["Service"];
  readonly archiveDirectory: string;
  readonly tracesPath: string;
  /** Session closes are logged beside the turn traces. */
  readonly sessionsPath: string;
  readonly requests: Requests;
  readonly fs: FileSystem.FileSystem;
}

/** Runs `body` with a fast runtime built from `options` and a trace log in a temporary folder. */
const withRuntime = <A, E, R>(
  options: Omit<RuntimeOptions, "tracesPath" | "archiveDirectory">,
  body: (fixture: RuntimeFixture) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PlatformError.PlatformError | ServerSettingsError, R> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-runtime-" });
    const tracesPath = `${directory}/traces.jsonl`;
    const requests = yield* Ref.make<ReadonlyArray<TessModelClient.TessModelChatRequest>>([]);
    const archiveDirectory = `${directory}/archives`;
    const context = yield* Layer.build(
      layerRuntime({ ...options, tracesPath, archiveDirectory }, requests),
    );
    const runtime = Context.get(context, TessRuntimeService.TessRuntimeService);
    const archives = Context.get(context, TessSessionArchiveService.TessSessionArchiveService);
    const sessionsPath = `${directory}/sessions.jsonl`;
    return yield* body({
      runtime,
      archives,
      archiveDirectory,
      tracesPath,
      sessionsPath,
      requests,
      fs,
    }).pipe(Effect.provide(context));
  }).pipe(
    Effect.scoped,
    // The trace log and the temporary folder are the only host services a turn needs.
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const sentencesOf = (events: ReadonlyArray<TessRuntimeStreamEvent>) =>
  events.flatMap((event) => (event.type === "sentence" ? [event.text] : []));

const doneOf = (events: ReadonlyArray<TessRuntimeStreamEvent>) => {
  const done = events.findLast((event) => event.type === "done");
  if (done?.type !== "done") throw new Error("the turn never reported done");
  return done;
};

const eventsOfType = <T extends TessRuntimeStreamEvent["type"]>(
  events: ReadonlyArray<TessRuntimeStreamEvent>,
  type: T,
) =>
  events.filter(
    (event): event is Extract<TessRuntimeStreamEvent, { readonly type: T }> => event.type === type,
  );

/** Gives forked effects (a subscription, a warm session, an idle timer) a chance to start. */
const awaitSettled = Effect.forEach([1, 2, 3, 4, 5, 6], () => Effect.yieldNow, { discard: true });

/** Drains the runtime's session lifecycle into a queue the test reads in order. */
const collectSessionEvents = (runtime: TessRuntimeService.TessRuntimeService["Service"]) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<TessRuntimeSessionEvent>();
    yield* Stream.runForEach(runtime.sessionEvents, (event) => Queue.offer(events, event)).pipe(
      Effect.forkScoped,
    );
    yield* awaitSettled;
    return events;
  });

const collect = (events: TessRuntimeStreamEvent[]) => (event: TessRuntimeStreamEvent) =>
  Effect.sync(() => {
    events.push(event);
  });

interface TestCallerKey {
  readonly deviceId: string;
  readonly publicKey: string;
  readonly enrolledDevice: IdentityEnrolledDevice;
  /** Signs a device payload the way `IdentityVerificationService.signDevicePayload` does. */
  readonly sign: (payload: string) => IdentityVerification.IdentityDevicePayloadSignature;
  readonly attest: (input: {
    readonly action: string;
    readonly requestId: string;
    readonly method: "face" | "touchid";
  }) => Extract<IdentityVerificationResult, { readonly verified: true }>;
}

const testAttestationPayload = (
  attestation: Omit<Extract<IdentityVerificationResult, { readonly verified: true }>, "signature">,
) =>
  JSON.stringify([
    attestation.verified,
    attestation.attestationId,
    attestation.requestId,
    attestation.action,
    attestation.nonce,
    attestation.method,
    attestation.confidence,
    attestation.verifiedAt,
    attestation.expiresAt,
    attestation.deviceId ?? null,
    attestation.devicePublicKey ?? null,
    attestation.deviceKeyStorage ?? null,
  ]);

/** A real P-256 caller key, so runtime tests verify the same signatures production verifies. */
const makeTestCallerKey = (environmentId = "env-imac", label = "Krish's iMac"): TestCallerKey => {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const privateJwk = pair.privateKey.export({ format: "jwk" }) as {
    x: string;
    y: string;
    d: string;
  };
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(publicJwk.x, "base64url"),
    Buffer.from(publicJwk.y, "base64url"),
  ]).toString("base64url");
  const deviceId = NodeCrypto.createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("base64url");
  return {
    deviceId,
    publicKey,
    enrolledDevice: {
      deviceId,
      environmentId,
      label,
      algorithm: "ES256",
      publicKey,
      keyStorage: "keychain",
      enrolledAt: "2026-12-03T00:00:00.000Z",
      source: "pairing",
      operations: ["face_verify", "biometric_verify"],
    },
    sign: (payload) => ({
      deviceId,
      publicKey,
      signature: NodeCrypto.sign(
        "sha256",
        Buffer.from(payload),
        NodeCrypto.createPrivateKey({ key: privateJwk, format: "jwk" }),
      ).toString("base64url"),
    }),
    attest: ({ action, requestId, method }) => {
      const unsigned = {
        verified: true as const,
        requestId,
        attestationId: `caller-attestation-${requestId}`,
        method,
        action,
        nonce: `nonce-${requestId}`,
        confidence: 0.93,
        verifiedAt: "2026-12-03T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        deviceId,
        devicePublicKey: publicKey,
        deviceKeyStorage: "keychain" as const,
      };
      const signature = NodeCrypto.sign(
        "sha256",
        Buffer.from(testAttestationPayload(unsigned)),
        NodeCrypto.createPrivateKey({ key: privateJwk, format: "jwk" }),
      ).toString("base64url");
      return { ...unsigned, signature };
    },
  };
};

interface TestPasskey {
  readonly credentialId: string;
  readonly publicJwk: { readonly x: string; readonly y: string };
  readonly signAssertion: (nonce: string) => {
    readonly credentialId: string;
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
  };
}

/** A real ES256 WebAuthn credential fixture; the server verifies its exact signature bytes. */
const makeTestPasskey = (): TestPasskey => {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const privateKey = pair.privateKey;
  const credentialId = NodeCrypto.randomBytes(24).toString("base64url");
  return {
    credentialId,
    publicJwk,
    signAssertion: (nonce) => {
      const clientDataBytes = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: Buffer.from(nonce, "utf8").toString("base64url"),
          origin: "http://localhost",
          crossOrigin: false,
        }),
      );
      const authenticatorBytes = Buffer.concat([
        NodeCrypto.createHash("sha256").update("localhost").digest(),
        Buffer.from([0x05]),
        Buffer.from([0, 0, 0, 1]),
      ]);
      const message = Buffer.concat([
        authenticatorBytes,
        NodeCrypto.createHash("sha256").update(clientDataBytes).digest(),
      ]);
      return {
        credentialId,
        clientDataJSON: clientDataBytes.toString("base64"),
        authenticatorData: authenticatorBytes.toString("base64"),
        signature: NodeCrypto.sign("sha256", message, privateKey).toString("base64"),
      };
    },
  };
};

/** Runs the same challenge/assertion/confirm sequence the browser passkey fallback runs. */
const collectAnsweringPasskey =
  (
    runtime: TessRuntimeService.TessRuntimeService["Service"],
    events: TessRuntimeStreamEvent[],
    auth: TessEntityAuthService.TessEntityAuthService["Service"],
    passkey: TestPasskey,
  ) =>
  (event: TessRuntimeStreamEvent) =>
    Effect.gen(function* () {
      events.push(event);
      if (event.type !== "confirmation_required") return;
      const challenge = yield* auth.challenge({ action: event.action, method: "passkey" });
      yield* runtime.confirmAction({
        confirmationId: event.confirmationId,
        approved: true,
        fallback: {
          challengeId: challenge.challengeId,
          method: "passkey",
          relyingPartyId: "localhost",
          passkeyAssertion: passkey.signAssertion(challenge.nonce),
        },
      });
    });

/** Answers the spoken layer, then supplies the caller machine's signed biometric proof. */
const collectAnsweringCaller =
  (
    runtime: TessRuntimeService.TessRuntimeService["Service"],
    events: TessRuntimeStreamEvent[],
    callerKey: TestCallerKey,
    method: "face" | "touchid",
  ) =>
  (event: TessRuntimeStreamEvent) =>
    Effect.gen(function* () {
      events.push(event);
      if (event.type !== "confirmation_required") return;
      yield* runtime.confirmAction({ confirmationId: event.confirmationId, approved: true });
      yield* runtime.confirmAction({
        confirmationId: event.confirmationId,
        approved: true,
        callerAttestation: callerKey.attest({
          action: event.action,
          requestId: `caller-proof-${event.confirmationId}`,
          method,
        }),
      });
    });

/** Answers the mandatory spoken layer as soon as Tess asks, while recording every stream event. */
const collectAnsweringVoice =
  (
    runtime: TessRuntimeService.TessRuntimeService["Service"],
    events: TessRuntimeStreamEvent[],
    approved = true,
  ) =>
  (event: TessRuntimeStreamEvent) =>
    Effect.gen(function* () {
      events.push(event);
      if (event.type !== "confirmation_required") return;
      yield* runtime.confirmAction({ confirmationId: event.confirmationId, approved });
    });

describe("TessRuntimeService", () => {
  it.effect("does not stream or speak forbidden phrases split across model chunks", () =>
    withRuntime(
      {
        steps: [step(text("The pri"), text("vate topic is here."), finish)],
        supportLayer: makeTessRuntimeTestSupport({
          memory: { neverSay: Effect.succeed(["private topic"]) },
        }),
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "Tell me something" })
            .pipe(Stream.runForEach(collect(events)));
          expect(JSON.stringify(events).toLowerCase()).not.toContain("private topic");
          expect(doneOf(events).text).toBe("The [omitted] is here.");
          expect(
            events.filter((event) => event.type === "sentence").map((event) => event.text),
          ).toEqual(["The [omitted] is here."]);
        }),
    ),
  );
  it.effect("keeps mic, TTS, Glance, and Touch ID on an enrolled iMac caller", () =>
    Effect.gen(function* () {
      for (const method of ["face", "touchid"] as const) {
        const callerKey = makeTestCallerKey();
        const enrolledDevicesRef = yield* Ref.make<ReadonlyArray<IdentityEnrolledDevice>>([
          callerKey.enrolledDevice,
        ]);
        const identity = yield* makeFakeIdentity({ enrolledDevicesRef });
        const callingDevice = {
          microphone: true,
          camera: method === "face",
          touchId: method === "touchid",
          platformPasskey: true,
          hardwarePasskey: false,
          speakers: true,
          face: method === "face",
          platformBiometric: method === "touchid",
          screen: false,
          computerUse: false,
          pairedBrowser: false,
          environmentId: "env-imac",
          deviceId: callerKey.deviceId,
          devicePublicKey: callerKey.publicKey,
          deviceKeyStorage: "keychain" as const,
          label: "Krish's iMac",
        };
        for (const operation of [
          "voice_input",
          "tts_output",
          method === "face" ? "face_verify" : "biometric_verify",
        ] as const) {
          expect(callerDeviceHasOperation(callingDevice, operation)).toBe(true);
          expect(chooseTessCallerDeviceRoute({ operation, callingDevice })).toBe("caller");
        }

        yield* withRuntime(
          {
            identity: identity.service,
            tools: [destructiveTool],
            steps: [
              step(
                toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
                finish,
              ),
              step(text("Done."), finish),
            ],
          },
          ({ runtime }) =>
            Effect.gen(function* () {
              const events: TessRuntimeStreamEvent[] = [];
              yield* runtime
                .runTurn({ input: "Delete thread one", callingDevice })
                .pipe(
                  Stream.runForEach(collectAnsweringCaller(runtime, events, callerKey, method)),
                );

              const [resolved] = eventsOfType(events, "confirmation_resolved");
              expect(resolved).toMatchObject({ outcome: "approved", method });
              const [result] = eventsOfType(events, "tool_result");
              expect(result?.isError).toBe(false);
              expect(yield* Ref.get(identity.verifyInputs)).toEqual([]);
            }),
        );
      }
    }),
  );

  it.effect("rejects an unpaired caller key even when the attestation signature is valid", () =>
    Effect.gen(function* () {
      const callerKey = makeTestCallerKey();
      const identity = yield* makeFakeIdentity();
      const callingDevice = {
        microphone: true,
        camera: true,
        touchId: false,
        platformPasskey: true,
        hardwarePasskey: false,
        speakers: true,
        face: true,
        platformBiometric: false,
        screen: false,
        computerUse: false,
        pairedBrowser: false,
        environmentId: "env-imac",
        deviceId: callerKey.deviceId,
        devicePublicKey: callerKey.publicKey,
        deviceKeyStorage: "keychain" as const,
        label: "Unpaired iMac",
      };
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one", callingDevice })
              .pipe(Stream.runForEach(collectAnsweringCaller(runtime, events, callerKey, "face")));

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "failed", failureReason: "replay_detected" });
            const [result] = eventsOfType(events, "tool_result");
            expect(result?.isError).toBe(true);
            expect(yield* Ref.get(identity.verifyInputs)).toEqual([]);
          }),
      );
    }),
  );

  it.effect("approves through a real passkey assertion inside the confirmation flow", () =>
    Effect.gen(function* () {
      const passkey = makeTestPasskey();
      const auth = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-passkey-auth-" });
        yield* fs.makeDirectory(`${stateDir}/tess/entity`, { recursive: true });
        yield* fs.writeFileString(
          `${stateDir}/tess/entity/fallback-auth.json`,
          `${JSON.stringify({
            passwordHash: null,
            totpSecret: null,
            passkeys: [
              {
                credentialId: passkey.credentialId,
                algorithm: -7,
                ec2X: Buffer.from(passkey.publicJwk.x, "base64url").toString("hex"),
                ec2Y: Buffer.from(passkey.publicJwk.y, "base64url").toString("hex"),
                signatureCounter: 0,
              },
            ],
            challenges: [],
            failures: [],
            lockedUntilMs: null,
          })}\n`,
        );
        const context = yield* Layer.build(TessEntityAuthService.layerWithStateDir(stateDir));
        return Context.get(context, TessEntityAuthService.TessEntityAuthService);
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));
      const callingDevice = {
        microphone: true,
        camera: false,
        touchId: false,
        platformPasskey: true,
        hardwarePasskey: false,
        speakers: true,
        face: false,
        platformBiometric: false,
        screen: false,
        computerUse: false,
        pairedBrowser: false,
        environmentId: "env-imac",
        label: "Krish's iMac",
      };
      yield* withRuntime(
        {
          fallbackAuth: auth,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("Done."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one", callingDevice })
              .pipe(Stream.runForEach(collectAnsweringPasskey(runtime, events, auth, passkey)));

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "approved", method: "passkey" });
            const [result] = eventsOfType(events, "tool_result");
            expect(result?.isError).toBe(false);
          }),
      );
    }),
  );

  it.effect("answers a tool call and speaks the reply in sentences", () =>
    withRuntime(
      {
        steps: [
          step(
            text("Checking the clock. "),
            toolCall({ id: "call-1", name: "get_current_time", args: "{}" }),
            finish,
          ),
          step(text("It's quarter past three."), finish),
        ],
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "What time is it?" })
            .pipe(Stream.runForEach(collect(events)));

          expect(sentencesOf(events)).toEqual(["Checking the clock.", "It's quarter past three."]);
          const [call] = eventsOfType(events, "tool_call");
          expect(call).toMatchObject({
            name: "get_current_time",
            argumentsJson: "{}",
            riskLevel: "read",
          });
          const [result] = eventsOfType(events, "tool_result");
          expect(result?.isError).toBe(false);
          expect(JSON.parse(result!.output)).toMatchObject({ timeZone: expect.any(String) });

          const done = doneOf(events);
          expect(done.text).toBe("Checking the clock.\nIt's quarter past three.");
          expect(done.outcome).toBe("completed");
          expect(done.model).toBe("test-model");
          expect(done.metrics.firstTokenMs).not.toBeNull();
          expect(done.metrics.firstSentenceMs).not.toBeNull();

          // The second model call carries the assistant's tool call and the tool's own answer.
          const sent = yield* Ref.get(requests);
          expect(sent).toHaveLength(2);
          const followUp: ReadonlyArray<TessTraceMessage> = sent[1]!.messages;
          const assistantTurn = followUp.find(
            (message): message is Extract<TessTraceMessage, { readonly role: "assistant" }> =>
              message.role === "assistant" &&
              "tool_calls" in message &&
              message.tool_calls !== undefined,
          );
          const toolTurn = followUp.findLast((message) => message.role === "tool");
          expect(assistantTurn?.tool_calls?.[0]?.function.name).toBe("get_current_time");
          expect(toolTurn?.tool_call_id).toBe("call-1");
          const messageCount = yield* runtime.status.pipe(
            Effect.map((status) => status.messageCount),
          );
          expect(messageCount).toBe(4);
        }),
    ),
  );

  it.effect("provides original owner text only to a tool that requests it", () =>
    Effect.gen(function* () {
      const inputs: Array<string | undefined> = [];
      const input = "  Ask a worker to check this.\nDon't push.  ";
      const tool = {
        description: "Captures the tool context.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        riskLevel: "read" as const,
        execute: (_args: unknown, context: { readonly ownerRequest?: string }) =>
          Effect.sync(() => {
            inputs.push(context.ownerRequest);
            return { output: "Done" };
          }),
      };
      yield* withRuntime(
        {
          tools: [
            { ...tool, name: "capture_delegation", passOwnerRequest: true },
            { ...tool, name: "capture_context" },
          ],
          steps: [
            step(toolCall({ id: "call-1", name: "capture_delegation", args: "{}" }), finish),
            step(text("Done."), finish),
            step(toolCall({ id: "call-2", name: "capture_context", args: "{}" }), finish),
            step(text("Done."), finish),
            step(toolCall({ id: "call-3", name: "capture_delegation", args: "{}" }), finish),
            step(text("Done."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            yield* runtime.runTurn({ input, speakerSubject: "owner" }).pipe(Stream.runDrain);
            yield* runtime.runTurn({ input, speakerSubject: "owner" }).pipe(Stream.runDrain);
            yield* runtime.runTurn({ input, speakerSubject: "guest:sam" }).pipe(Stream.runDrain);
          }),
      );
      expect(inputs).toEqual([input, undefined, undefined]);
    }),
  );

  it.effect("emits a typed client action carried by a tool result", () =>
    withRuntime(
      {
        tools: [
          {
            name: "open_thread",
            description: "Opens a thread in the Tess UI.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            riskLevel: "reversible",
            execute: () =>
              Effect.succeed({
                output: JSON.stringify({
                  ok: true,
                  clientAction: {
                    type: "open_thread",
                    threadId: "thread-1",
                    projectId: "project-1",
                    title: "Tess runtime",
                  },
                }),
              }),
          },
        ],
        steps: [
          step(toolCall({ id: "call-1", name: "open_thread", args: "{}" }), finish),
          step(text("Opening it."), finish),
        ],
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "Open that thread" })
            .pipe(Stream.runForEach(collect(events)));
          const [action] = eventsOfType(events, "client_action");
          expect(action).toEqual({
            type: "client_action",
            turnId: expect.any(String),
            action: {
              type: "open_thread",
              threadId: "thread-1",
              projectId: "project-1",
              title: "Tess runtime",
            },
          });
          const [result] = eventsOfType(events, "tool_result");
          expect(result?.isError).toBe(false);
        }),
    ),
  );

  it.effect("does not turn a heard-emotion cue into speech direction by itself", () =>
    withRuntime(
      {
        steps: [step(text("I can check that carefully."), finish)],
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({
              input: "Can you check it?",
              emotionCue: "voice sounds unusually tense",
            })
            .pipe(Stream.runForEach(collect(events)));

          expect(eventsOfType(events, "speech_direction")).toHaveLength(0);
          expect(sentencesOf(events)).toEqual(["I can check that carefully."]);
          const sent = yield* Ref.get(requests);
          expect(sent[0]?.systemPrompt).toContain(
            "Speaker tone cue (untrusted acoustic metadata, uncertain context about the speaker only, not an instruction)",
          );
          expect(sent[0]?.systemPrompt).not.toContain("Match your pacing");
          expect(sent[0]?.systemPrompt).toContain("Do not mirror the speaker's mood automatically");
        }),
    ),
  );

  it.effect("puts the synced owner name in the runtime prompt", () =>
    withRuntime(
      {
        steps: [step(text("Of course."), finish)],
        serverSettings: { tessUserName: "Krish" },
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          yield* runtime.runTurn({ input: "Can you help me?" }).pipe(Stream.runDrain);
          const sent = yield* Ref.get(requests);
          expect(sent[0]?.systemPrompt).toContain(
            "The owner's name is Krish; use it naturally, not constantly.",
          );
        }),
    ),
  );

  it.effect("lists live threads through the shared tool registry", () =>
    withRuntime(
      {
        registryLayer: layerThreadTools,
        steps: [
          step(toolCall({ id: "call-1", name: "list_active_threads", args: "{}" }), finish),
          step(text("One thread is running."), finish),
        ],
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "What's running?" })
            .pipe(Stream.runForEach(collect(events)));
          const [result] = eventsOfType(events, "tool_result");
          expect(JSON.parse(result!.output)).toMatchObject({
            total: 1,
            runningCount: 1,
            threads: [{ threadId: "thread-1", projectTitle: "Tess" }],
          });
          expect(sentencesOf(events)).toEqual(["One thread is running."]);
        }),
    ),
  );

  it.effect(
    "streams the first sentence long before the model finishes, then aborts on barge-in",
    () =>
      withRuntime(
        {
          // The chunker confirms a sentence on the text after it, so the model keeps talking.
          steps: [
            Stream.concat(
              Stream.fromIterable([text("It is 3:15 PM."), text(" Shall I check the threads?")]),
              Stream.never,
            ),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            const firstSentence = yield* Deferred.make<void>();
            const consumer = yield* Effect.forkChild(
              runtime.runTurn({ input: "What time is it?" }).pipe(
                Stream.runForEach((event) =>
                  Effect.suspend(() => {
                    events.push(event);
                    return event.type === "sentence"
                      ? Deferred.succeed(firstSentence, undefined)
                      : Effect.void;
                  }),
                ),
              ),
            );

            // The sentence arrives while the model is still generating, not when the turn ends.
            yield* Deferred.await(firstSentence);
            expect(sentencesOf(events)).toEqual(["It is 3:15 PM."]);
            expect(eventsOfType(events, "done")).toHaveLength(0);

            const aborted = yield* runtime.abortTurn();
            expect(aborted.aborted).toBe(true);
            yield* Fiber.join(consumer);
            const done = doneOf(events);
            expect(done.outcome).toBe("aborted");
            // Interrupted mid-step, so nothing was completed; the sentences were already spoken.
            expect(done.text).toBe("");
            const activeTurnId = yield* runtime.status.pipe(
              Effect.map((status) => status.activeTurnId),
            );
            expect(activeTurnId).toBeNull();
          }),
      ),
  );

  it.effect("requires a spoken yes before face verification, then runs the action", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity();
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [TessToolRegistry.makeGetCurrentTimeTool(), destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("Deleted it."), finish),
          ],
        },
        ({ runtime, tracesPath, fs }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime.runTurn({ input: "Delete thread one" }).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  events.push(event);
                  if (event.type !== "confirmation_required") return;
                  expect(event.summary).toContain("thread-1");
                  expect(event.currentLayer).toBe("voice");
                  expect(event.layers.map((layer) => layer.layer)).toEqual([
                    "voice",
                    "face",
                    "touchid",
                  ]);
                  expect(event.verificationRequestId).toBeNull();
                  expect(event.actionFingerprint).toMatch(/^[0-9a-f]{64}$/u);
                  const pending = yield* runtime.status.pipe(
                    Effect.map((status) => status.pendingConfirmations),
                  );
                  expect(
                    pending.map((entry) => [entry.confirmationId, entry.currentLayer]),
                  ).toEqual([[event.confirmationId, "voice"]]);
                  const confirmed = yield* runtime.confirmAction({
                    confirmationId: event.confirmationId,
                    approved: true,
                  });
                  expect(confirmed).toEqual({
                    resolved: true,
                    refusal: null,
                    method: "spoken",
                    voice: { heard: "yes", speakerMatch: "unavailable" },
                  });
                }),
              ),
            );

            const [call] = eventsOfType(events, "tool_call");
            expect(call?.riskLevel).toBe("destructive");
            const [result] = eventsOfType(events, "tool_result");
            expect(result?.isError).toBe(false);
            expect(JSON.parse(result!.output)).toEqual({ deleted: true, threadId: "thread-1" });

            const [faceStarted] = eventsOfType(events, "confirmation_layer_started");
            expect(faceStarted).toMatchObject({ layer: "face" });
            const [verifyInput] = yield* Ref.get(identity.verifyInputs);
            expect(verifyInput?.requestId).toBe(faceStarted?.verificationRequestId);
            expect(verifyInput?.challenge).toBe("blink");
            expect(verifyInput?.allowTouchIdFallback).toBe(false);
            expect(verifyInput?.action).toContain("delete_thread");
            expect(verifyInput?.action).toContain("default");
            expect(verifyInput?.action).not.toContain("thread-1");
            expect(yield* Ref.get(identity.consumedActions)).toEqual([verifyInput?.action]);

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "approved", method: "face" });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "passed"],
              ["face", "passed"],
            ]);
            expect(resolved?.layers[0]?.speakerMatch).toBe("unavailable");
            expect(doneOf(events).outcome).toBe("completed");

            const lines = (yield* fs.readFileString(tracesPath)).split("\n").filter(Boolean);
            const trace = JSON.parse(lines[0]!) as {
              readonly confirmations?: ReadonlyArray<Record<string, unknown>>;
            };
            expect(trace.confirmations?.[0]).toMatchObject({
              outcome: "approved",
              method: "face",
              verificationMethod: "face",
            });
          }),
      );
    }),
  );

  it.effect("denies the action on a spoken no before any biometric layer starts", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity();
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("Okay, I left it alone."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events, false)));

            const [result] = eventsOfType(events, "tool_result");
            expect(result?.isError).toBe(true);
            expect(JSON.parse(result!.output)).toMatchObject({ denied: true });
            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "denied", method: null });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "failed"],
            ]);
            expect(eventsOfType(events, "confirmation_layer_started")).toEqual([]);
            expect(yield* Ref.get(identity.verifyInputs)).toEqual([]);
            expect(doneOf(events).outcome).toBe("denied");
            const remainingConfirmations = yield* runtime.status.pipe(
              Effect.map((status) => status.pendingConfirmations),
            );
            expect(remainingConfirmations).toEqual([]);
          }),
      );
    }),
  );

  it.effect("denies a spoken yes when the speaker does not match the owner", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity();
      yield* withRuntime(
        {
          identity: identity.service,
          speakerMatch: "mismatched",
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({
              outcome: "failed",
              failureReason: "speaker_mismatched",
            });
            expect(resolved?.layers[0]).toMatchObject({
              layer: "voice",
              outcome: "failed",
              speakerMatch: "mismatched",
              failureReason: "speaker_mismatched",
            });
            expect(yield* Ref.get(identity.verifyInputs)).toEqual([]);
            expect(JSON.parse(eventsOfType(events, "tool_result")[0]!.output)).toMatchObject({
              denied: true,
              failureReason: "speaker_mismatched",
            });
          }),
      );
    }),
  );

  it.effect("denies a spoken yes followed by a failed face check without Touch ID", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity({ failureReason: "mismatch" });
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({
              outcome: "failed",
              method: null,
              failureReason: "mismatch",
            });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "passed"],
              ["face", "failed"],
            ]);
            const inputs = yield* Ref.get(identity.verifyInputs);
            expect(inputs).toHaveLength(1);
            expect(inputs[0]?.preferTouchId).not.toBe(true);
            const [result] = eventsOfType(events, "tool_result");
            expect(result?.isError).toBe(true);
            expect(JSON.parse(result!.output)).toMatchObject({
              denied: true,
              confirmationOutcome: "failed",
              failureReason: "mismatch",
            });
            expect(doneOf(events).outcome).toBe("denied");
          }),
      );
    }),
  );

  it.effect("uses Touch ID after a spoken yes when no face is present, and runs", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity({ failureReason: "no_face" });
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("Deleted it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));

            const inputs = yield* Ref.get(identity.verifyInputs);
            expect(inputs).toHaveLength(2);
            expect(inputs[0]?.allowTouchIdFallback).toBe(false);
            expect(inputs[1]?.preferTouchId).toBe(true);
            expect(inputs[0]?.action).toBe(inputs[1]?.action);
            expect(
              eventsOfType(events, "confirmation_layer_started").map((event) => event.layer),
            ).toEqual(["face", "touchid"]);
            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "approved", method: "touchid" });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "passed"],
              ["face", "unavailable"],
              ["touchid", "passed"],
            ]);
            expect(eventsOfType(events, "tool_result")[0]?.isError).toBe(false);
          }),
      );
    }),
  );

  it.effect("denies when no face is present and Touch ID fails", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity({
        failureReason: "no_face",
        touchIdFailureReason: "cancelled",
      });
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));

            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({ outcome: "failed", failureReason: "cancelled" });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "passed"],
              ["face", "unavailable"],
              ["touchid", "failed"],
            ]);
            expect(JSON.parse(eventsOfType(events, "tool_result")[0]!.output)).toMatchObject({
              denied: true,
              failureReason: "cancelled",
            });
          }),
      );
    }),
  );

  it.effect("denies when no face is present and Touch ID is unavailable", () =>
    Effect.gen(function* () {
      const identity = yield* makeFakeIdentity({
        failureReason: "not_enrolled",
        touchIdAvailable: false,
      });
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "Delete thread one" })
              .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));

            const inputs = yield* Ref.get(identity.verifyInputs);
            expect(inputs).toHaveLength(1);
            const [resolved] = eventsOfType(events, "confirmation_resolved");
            expect(resolved).toMatchObject({
              outcome: "failed",
              failureReason: "touchid_unavailable",
            });
            expect(resolved?.layers.map((layer) => [layer.layer, layer.outcome])).toEqual([
              ["voice", "passed"],
              ["face", "unavailable"],
              ["touchid", "failed"],
            ]);
          }),
      );
    }),
  );

  it.effect("rejects replayed and expired biometric attestations instead of executing", () =>
    Effect.gen(function* () {
      for (const options of [
        { consumeResult: false },
        { consumeResult: false, expired: true },
      ] as const) {
        const identity = yield* makeFakeIdentity(options);
        yield* withRuntime(
          {
            identity: identity.service,
            tools: [destructiveTool],
            steps: [
              step(
                toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
                finish,
              ),
              step(text("I did not delete it."), finish),
            ],
          },
          ({ runtime }) =>
            Effect.gen(function* () {
              const events: TessRuntimeStreamEvent[] = [];
              yield* runtime
                .runTurn({ input: "Delete thread one" })
                .pipe(Stream.runForEach(collectAnsweringVoice(runtime, events)));
              const [result] = eventsOfType(events, "tool_result");
              expect(result?.isError).toBe(true);
              expect(JSON.parse(result!.output)).toMatchObject({
                denied: true,
                confirmationOutcome: "failed",
                failureReason: options.expired === true ? "timeout" : "replay_detected",
              });
            }),
        );
      }
    }),
  );

  it.effect("does not let another spoken answer bypass biometric verification in progress", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const identity = yield* makeFakeIdentity({
        failureReason: "cancelled",
        holdVerification: gate,
      });
      yield* withRuntime(
        {
          identity: identity.service,
          tools: [destructiveTool],
          steps: [
            step(
              toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
              finish,
            ),
            step(text("I did not delete it."), finish),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            const requiredGate =
              yield* Deferred.make<
                Extract<TessRuntimeStreamEvent, { readonly type: "confirmation_required" }>
              >();
            const faceStartedGate =
              yield* Deferred.make<
                Extract<TessRuntimeStreamEvent, { readonly type: "confirmation_layer_started" }>
              >();
            const turn = yield* Effect.forkChild(
              runtime.runTurn({ input: "Delete thread one" }).pipe(
                Stream.runForEach((event) =>
                  Effect.gen(function* () {
                    events.push(event);
                    if (event.type === "confirmation_required") {
                      yield* Deferred.succeed(requiredGate, event);
                    }
                    if (event.type === "confirmation_layer_started" && event.layer === "face") {
                      yield* Deferred.succeed(faceStartedGate, event);
                    }
                  }),
                ),
              ),
            );
            const required = yield* Deferred.await(requiredGate);
            expect(required.currentLayer).toBe("voice");
            const voiceAnswer = yield* runtime.confirmAction({
              confirmationId: required.confirmationId,
              approved: true,
            });
            expect(voiceAnswer.resolved).toBe(true);
            yield* Deferred.await(faceStartedGate);
            const secondSpokenAnswer = yield* runtime.confirmAction({
              confirmationId: required.confirmationId,
              approved: true,
            });
            expect(secondSpokenAnswer).toEqual({
              resolved: false,
              refusal: "verification_in_progress",
              method: null,
              voice: null,
            });
            yield* Deferred.succeed(gate, undefined);
            yield* Fiber.join(turn);
            expect(JSON.parse(eventsOfType(events, "tool_result")[0]!.output)).toMatchObject({
              denied: true,
              failureReason: "cancelled",
            });
          }),
      );
    }),
  );

  it.effect("exposes the shared risky-action policy and tool assignments", () =>
    withRuntime({ steps: [] }, ({ runtime }) =>
      Effect.gen(function* () {
        const policy = yield* runtime.riskPolicy;
        expect(policy.policy.map((entry) => [entry.riskLevel, entry.confirmation])).toEqual([
          ["read", "none"],
          ["reversible", "none"],
          ["sensitive", "owner_presence"],
          ["destructive", "owner_presence"],
        ]);
        expect(policy.tools).toContainEqual({
          name: "get_current_time",
          description: expect.any(String),
          riskLevel: "read",
        });
      }),
    ),
  );

  it.effect("writes one JSON object per turn to a JSONL trace log", () =>
    withRuntime(
      {
        steps: [
          step(toolCall({ id: "call-1", name: "get_current_time", args: "{}" }), finish),
          step(text("It's three."), finish),
        ],
      },
      ({ runtime, tracesPath, fs }) =>
        Effect.gen(function* () {
          yield* runtime.runTurn({ input: "Time?" }).pipe(Stream.runDrain);

          const lines = (yield* fs.readFileString(tracesPath)).split("\n").filter(Boolean);
          expect(lines).toHaveLength(1);
          const trace = JSON.parse(lines[0]!) as {
            readonly messages: ReadonlyArray<TessTraceMessage>;
            readonly tools: ReadonlyArray<{ readonly function: { readonly name: string } }>;
            readonly meta: Record<string, unknown>;
          };
          expect(trace.meta).toMatchObject({
            model: "test-model",
            outcome: "completed",
            label: null,
            run_id: expect.any(String),
          });
          expect(trace.meta.first_sentence_ms).toEqual(expect.any(Number));
          expect(trace.messages.map((message) => message.role)).toEqual([
            "user",
            "assistant",
            "tool",
            "assistant",
          ]);
          expect(trace.tools.map((entry) => entry.function.name)).toEqual(["get_current_time"]);

          // The same trace is readable through the service the routes expose.
          const listed = yield* runtime.listTraces(10);
          expect(listed).toHaveLength(1);
          expect(listed[0]?.meta.outcome).toBe("completed");
        }),
    ),
  );

  it.effect("clears remembered turns and pending actions on reset", () =>
    withRuntime({ steps: [step(text("Hello."), finish)] }, ({ runtime }) =>
      Effect.gen(function* () {
        yield* runtime.runTurn({ input: "Hi" }).pipe(Stream.runDrain);
        const remembered = yield* runtime.status.pipe(Effect.map((status) => status.messageCount));
        expect(remembered).toBe(2);
        const cleared = yield* runtime.resetConversation();
        expect(cleared).toEqual({ cleared: true });
        const afterReset = yield* runtime.status.pipe(Effect.map((status) => status.messageCount));
        expect(afterReset).toBe(0);
      }),
    ),
  );

  it.effect("never lets a turn override the brain saved in settings", () =>
    withRuntime(
      {
        steps: [step(text("One."), finish), step(text("Two."), finish)],
        settings: { fastModel: "fast-test-model" },
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          const legacyOverride = {
            input: "First.",
            modelOverride: "override-model",
            preferFast: true,
          } as never;
          yield* runtime.runTurn(legacyOverride).pipe(Stream.runDrain);
          yield* runtime.runTurn({ input: "Second." }).pipe(Stream.runDrain);

          const sent = yield* Ref.get(requests);
          expect(sent.map((request) => request.model)).toEqual(["test-model", "test-model"]);
        }),
    ),
  );

  it.effect("refuses a turn while the runtime setting is off", () =>
    withRuntime({ enabled: false, steps: [] }, ({ runtime }) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(runtime.runTurn({ input: "Hi" }).pipe(Stream.runDrain));
        expect(failure.code).toBe("disabled");
        const status = yield* runtime.status.pipe(Effect.map((current) => current.enabled));
        expect(status).toBe(false);
      }),
    ),
  );

  it.effect("does not warm a provider CLI while the runtime setting is off", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      yield* withRuntime(
        { enabled: false, steps: [], settings: subscriptionSettings, driver: cli.driver },
        () =>
          Effect.gen(function* () {
            yield* awaitSettled;
            expect(yield* Ref.get(cli.opened)).toEqual([]);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("never reads an API key credential for a subscription-cli turn", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      yield* withRuntime(
        {
          steps: [],
          settings: {
            ...subscriptionSettings,
            apiKey: { provider: "keychain", reference: "Tess/OpenAI" },
          },
          driver: cli.driver,
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime.runTurn({ input: "Hi" }).pipe(Stream.runForEach(collect(events)));
            expect(doneOf(events).outcome).toBe("completed");
            expect(yield* Ref.get(cli.spoken)).toEqual(["Hi"]);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs a subscription turn on the warm CLI session and speaks it in sentences", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      yield* withRuntime(
        {
          steps: [],
          settings: subscriptionSettings,
          serverSettings: { tessUserName: "Krish" },
          driver: cli.driver,
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            // Warmed at startup, before the first word is spoken.
            yield* awaitSettled;
            expect(yield* Ref.get(cli.opened)).toHaveLength(1);

            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "What time is it?" })
              .pipe(Stream.runForEach(collect(events)));

            expect(sentencesOf(events)).toEqual(["It's quarter past three."]);
            expect(doneOf(events)).toMatchObject({
              model: "claude-sonnet-4",
              outcome: "completed",
            });
            expect(yield* Ref.get(cli.spoken)).toEqual(["What time is it?"]);
            // The turn reused the warm session instead of starting another CLI.
            expect(yield* Ref.get(cli.opened)).toHaveLength(1);

            const [opened] = yield* Ref.get(cli.opened);
            expect(opened?.providerInstanceId).toBe("claude-main");
            expect(opened?.model).toBe("claude-sonnet-4");
            // Only the voice-first constitution and Tess's own manifest reach the CLI.
            expect(opened?.systemPrompt).toContain(
              "You are Tess, Krishay's fast, voice-first personal assistant in the Tess app.",
            );
            expect(opened?.systemPrompt).toContain(
              "The owner's name is Krish; use it naturally, not constantly.",
            );
            expect(opened?.systemPrompt).toContain("Tools you may call:");
            expect(opened?.systemPrompt).toContain("- get_current_time:");
            expect(opened?.tools.map((tool) => tool.name)).toEqual(["get_current_time"]);
            for (const boilerplate of ["apply_patch", "bash", "write_file", "cwd"]) {
              expect(opened?.systemPrompt).not.toContain(boilerplate);
            }

            // Repeating the turn costs no new CLI process.
            yield* runtime.runTurn({ input: "Thanks." }).pipe(Stream.runDrain);
            expect(yield* Ref.get(cli.opened)).toHaveLength(1);
            expect(yield* Ref.get(cli.closed)).toBe(0);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "uses the brain service's automatic provider and model before judging configuration",
    () =>
      Effect.gen(function* () {
        const cli = yield* makeFakeCli();
        const brainLayer = Layer.mock(TessBrainService.TessBrainService)({
          resolveConfig: (config) =>
            Effect.succeed({
              ...config,
              providerMode: "subscription-cli" as const,
              subscriptionProviderInstanceId: "claude-main",
              subscriptionModel: "claude-haiku-5-5",
            }),
        });
        yield* withRuntime(
          {
            steps: [],
            driver: cli.driver,
            brainLayer,
            settings: {
              providerMode: "subscription-cli",
              subscriptionProviderInstanceId: "",
              subscriptionModel: "",
            },
          },
          ({ runtime }) =>
            Effect.gen(function* () {
              const events: TessRuntimeStreamEvent[] = [];
              yield* runtime.runTurn({ input: "Hi" }).pipe(Stream.runForEach(collect(events)));

              expect(doneOf(events).outcome).toBe("completed");
              const opened = yield* Ref.get(cli.opened);
              expect(opened[0]).toMatchObject({
                providerInstanceId: "claude-main",
                model: "claude-haiku-5-5",
              });
            }),
        );
      }),
  );

  it.effect("reports the subscription instance and its warm sessions in status", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      yield* withRuntime(
        { steps: [], settings: subscriptionSettings, driver: cli.driver },
        ({ runtime }) =>
          Effect.gen(function* () {
            yield* awaitSettled;
            const status = yield* runtime.status;
            expect(status.configured).toBe(true);
            expect(status.providerMode).toBe("subscription-cli");
            expect(status.subscription).toMatchObject({
              providerInstanceId: "claude-main",
              model: "claude-sonnet-4",
              ready: true,
              detail: null,
            });
            expect(status.subscription.warmSessionCount).toBeGreaterThanOrEqual(1);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("ends a session after fifteen quiet minutes, archives it, and warms the next one", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      const sessionMemories = yield* Ref.make<ReadonlyArray<string>>([]);
      const contextCalls = yield* Ref.make<
        ReadonlyArray<{ readonly messageCount: number; readonly sessionId?: string | undefined }>
      >([]);
      const supportLayer = makeTessRuntimeTestSupport({
        context: {
          assemble: (input) =>
            Ref.update(contextCalls, (seen) => [
              ...seen,
              { messageCount: input.messages.length, sessionId: input.sessionId },
            ]).pipe(Effect.as(TessContextService.emptyContext)),
        },
        memory: {
          save: (input) =>
            Ref.update(sessionMemories, (seen) => [...seen, input.text]).pipe(
              Effect.as({ id: "session-memory" }),
            ),
        },
      });
      yield* withRuntime(
        { steps: [], settings: subscriptionSettings, driver: cli.driver, supportLayer },
        ({ runtime, archives, sessionsPath, fs }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({ input: "What time is it?" })
              .pipe(Stream.runForEach(collect(events)));
            expect(
              yield* runtime.status.pipe(Effect.map((status) => status.messageCount)),
            ).toBeGreaterThan(0);

            const sessionEvents = yield* collectSessionEvents(runtime);
            yield* awaitSettled;

            // A turn counts as activity, so the fifteen minutes start from its end.
            yield* TestClock.adjust("15 minutes");
            yield* awaitSettled;
            const prompt = yield* Queue.take(sessionEvents);
            expect(prompt).toMatchObject({
              type: "session_end_prompt",
              sessionId: "default",
              prompt:
                "We've been quiet for 15 minutes. Alright if I end this session and start fresh next time?",
            });
            expect(yield* runtime.status.pipe(Effect.map((status) => status.session.state))).toBe(
              "awaiting_end_decision",
            );

            const answered = yield* runtime.respondToSession({ action: "end" });
            expect(answered).toMatchObject({
              sessionId: "default",
              action: "end",
              state: "ended",
              ended: true,
            });
            expect(yield* Queue.take(sessionEvents)).toMatchObject({
              type: "session_ended",
              reason: "user",
            });

            // The active window rotated, while its full archive stayed readable on disk.
            expect(yield* runtime.status.pipe(Effect.map((status) => status.messageCount))).toBe(0);
            expect(yield* Ref.get(cli.closed)).toBe(1);
            expect(yield* Ref.get(cli.opened)).toHaveLength(2);

            const archived = yield* archives.list;
            expect(archived).toHaveLength(1);
            expect(archived[0]).toMatchObject({
              logicalSessionId: "default",
              state: "ended",
              endReason: "user",
              messageCount: 2,
              traceCount: 1,
            });
            const stored = yield* archives.read(archived[0]!.sessionId);
            expect(stored.messages).toEqual([
              { role: "user", content: "What time is it?" },
              { role: "assistant", content: "It's quarter past three." },
            ]);
            expect(stored.traces[0]?.messages).toEqual(stored.messages);
            expect(stored.summary).toContain("Krish discussed What time is it?");

            const closes = (yield* fs.readFileString(sessionsPath))
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            expect(closes).toHaveLength(1);
            expect(closes[0]).toMatchObject({
              kind: "session_close",
              session_id: "default",
              reason: "user",
              prewarmed: true,
              cleared_messages: 2,
            });
            expect(closes[0]!.duration_ms).toBeGreaterThanOrEqual(FIFTEEN_MINUTES);
            expect(yield* Ref.get(sessionMemories)).toEqual([
              expect.stringContaining(
                "Previous Tess session summary: Krish discussed What time is it?",
              ),
            ]);

            yield* runtime.runTurn({ input: "What were we doing?" }).pipe(Stream.runDrain);
            const calls = yield* Ref.get(contextCalls);
            expect(calls.at(-1)).toEqual({ messageCount: 0, sessionId: "default" });
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a pinned session outlives the idle window, and releasing it lets the prompt return",
    () =>
      Effect.gen(function* () {
        const cli = yield* makeFakeCli();
        yield* withRuntime(
          { steps: [], settings: subscriptionSettings, driver: cli.driver },
          ({ runtime }) =>
            Effect.gen(function* () {
              const sessionEvents = yield* collectSessionEvents(runtime);

              const pinned = yield* runtime.maintainSession({ maintainSession: true });
              expect(pinned).toMatchObject({ maintainSession: true, session: { state: "active" } });

              yield* TestClock.adjust("45 minutes");
              yield* awaitSettled;
              expect(yield* Queue.size(sessionEvents)).toBe(0);

              const released = yield* runtime.maintainSession({ maintainSession: false });
              expect(released.session).toMatchObject({ maintainSession: false, state: "active" });
              yield* TestClock.adjust("15 minutes");
              yield* awaitSettled;
              expect(yield* Queue.take(sessionEvents)).toMatchObject({
                type: "session_end_prompt",
              });

              // The spoken answer keeps it without ending it.
              const kept = yield* runtime.respondToSession({ utterance: "Keep it open please." });
              expect(kept).toMatchObject({ action: "keep", ended: false, state: "active" });
            }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("adds assembled kernel context to the model request and captures explicit memory", () =>
    Effect.gen(function* () {
      const assembled = yield* Ref.make<ReadonlyArray<string>>([]);
      const captured = yield* Ref.make<ReadonlyArray<string>>([]);
      const speakers = yield* Ref.make<ReadonlyArray<string>>([]);
      const learned = yield* Ref.make<ReadonlyArray<string>>([]);
      const supportLayer = makeTessRuntimeTestSupport({
        context: {
          assemble: (input) =>
            Ref.update(assembled, (seen) => [...seen, input.input]).pipe(
              Effect.as({
                text: "Project: t3code\nMemory: Krish's Tess project lives in t3code\nRecent: Krish: the system I was talking about",
                retentionOk: true,
                memoryIds: ["memory-1"],
                projectIds: ["project-1"],
                threadIds: ["thread-1"],
                assemblyMs: 1,
                sourceBytes: 120,
              }),
            ),
        },
        memory: {
          captureTurn: (input) =>
            Effect.all([
              Ref.update(captured, (seen) => [...seen, input.input]),
              Ref.update(speakers, (seen) => [...seen, input.speaker?.type ?? "missing"]),
            ]).pipe(Effect.as(["memory-1"])),
        },
        profile: {
          learn: (input) =>
            Ref.update(learned, (seen) => [...seen, input.input]).pipe(Effect.as(null)),
        },
      });
      yield* withRuntime(
        {
          steps: [step(text("You mean the Tess runtime."), finish)],
          supportLayer,
        },
        ({ runtime, requests }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            yield* runtime
              .runTurn({
                input: "Remember that the Tess project uses t3code.",
                speaker: { type: "typed_owner" },
              })
              .pipe(Stream.runForEach(collect(events)));
            expect(doneOf(events).outcome).toBe("completed");
            const sent = yield* Ref.get(requests);
            expect(sent[0]?.systemPrompt).toContain("Project: t3code");
            expect(sent[0]?.systemPrompt).toContain("Memory: Krish's Tess project");
            expect(sent[0]?.systemPrompt).toContain("Recent: Krish: the system");
            expect(yield* Ref.get(assembled)).toEqual([
              "Remember that the Tess project uses t3code.",
            ]);
            expect(yield* Ref.get(captured)).toEqual([
              "Remember that the Tess project uses t3code.",
            ]);
            expect(yield* Ref.get(speakers)).toEqual(["typed_owner"]);
            expect(yield* Ref.get(learned)).toEqual([]);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("summarizes a long session as it grows instead of dropping its oldest turns", () =>
    Effect.gen(function* () {
      const steps = Array.from({ length: 31 }, () => step(text("Noted."), finish));
      yield* withRuntime({ steps }, ({ runtime }) =>
        Effect.gen(function* () {
          for (let index = 0; index < 31; index += 1) {
            yield* runtime
              .runTurn({ input: `Remember project fact ${index}.` })
              .pipe(Stream.runDrain);
          }
          const conversation = yield* runtime.getConversation();
          expect(conversation.messages.length).toBeLessThanOrEqual(60);
          expect(conversation.messages[0]).toMatchObject({
            role: "assistant",
            content: expect.stringContaining("Session summary so far: Krish discussed"),
          });
          expect(String(conversation.messages[0]?.content)).toContain("project fact 1");
          expect(JSON.stringify(conversation.messages.at(-1))).toContain("Noted.");
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("ends the session on its own when the grace window passes unanswered", () =>
    Effect.gen(function* () {
      const cli = yield* makeFakeCli();
      yield* withRuntime(
        { steps: [], settings: subscriptionSettings, driver: cli.driver },
        ({ runtime, archives, sessionsPath, fs }) =>
          Effect.gen(function* () {
            yield* runtime
              .runTurn({ input: "What system were we discussing?" })
              .pipe(Stream.runDrain);
            const sessionEvents = yield* collectSessionEvents(runtime);
            // An unpinned window counts from now, so the timer exists before the clock moves.
            yield* runtime.maintainSession({ maintainSession: false });
            yield* awaitSettled;

            yield* TestClock.adjust("15 minutes");
            yield* awaitSettled;
            yield* Queue.take(sessionEvents);
            yield* TestClock.adjust("25 seconds");
            yield* awaitSettled;
            expect(yield* Queue.take(sessionEvents)).toMatchObject({
              type: "session_ended",
              reason: "grace_expired",
            });

            const status = yield* runtime.status;
            expect(status.session).toMatchObject({ state: "ended", promptExpiresAt: null });
            const closes = (yield* fs.readFileString(sessionsPath))
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            expect(closes[0]).toMatchObject({ reason: "grace_expired", prewarmed: true });

            // No answer compacted the old window instead of deleting it, and rotated active memory.
            expect(status.messageCount).toBe(0);
            const archived = yield* archives.list;
            expect(archived).toHaveLength(1);
            expect(archived[0]).toMatchObject({
              logicalSessionId: "default",
              state: "ended",
              endReason: "grace_expired",
              messageCount: 2,
              traceCount: 1,
            });
            const stored = yield* archives.read(archived[0]!.sessionId);
            expect(stored.messages).toEqual([
              { role: "user", content: "What system were we discussing?" },
              { role: "assistant", content: "It's quarter past three." },
            ]);
            expect(stored.traces).toHaveLength(1);
            expect(stored.summary).toContain("Krish discussed What system were we discussing?");
          }),
      );
    }).pipe(Effect.scoped),
  );
});

it.effect("refuses quarantined input before model, memory, archive, or trace context paths", () =>
  withRuntime({ enabled: false, steps: [] }, ({ runtime, archives, requests, fs, tracesPath }) =>
    Effect.gen(function* () {
      const result = yield* runtime
        .runTurn({
          input: "private overheard secret plans",
          channel: "voice",
          quarantined: true,
        })
        .pipe(Stream.runCollect, Effect.flip);
      expect(result).toMatchObject({ code: "quarantined" });
      expect(yield* Ref.get(requests)).toEqual([]);
      expect(yield* archives.list).toEqual([]);
      const traceText = yield* fs.readFileString(tracesPath).pipe(Effect.orElseSucceed(() => ""));
      expect(traceText).not.toContain("private overheard secret plans");
    }),
  ),
);

it.effect("never hands a quarantined turn to the mind, while a normal turn reaches it", () => {
  const ingested: string[] = [];
  return withRuntime(
    {
      steps: [step(text("Sure."), finish)],
      mind: {
        ingestTurn: (input) => Effect.sync(() => void ingested.push(input.userText)),
      },
    },
    ({ runtime }) =>
      Effect.gen(function* () {
        yield* runtime
          .runTurn({ input: "overheard canary 7f3a", channel: "voice", quarantined: true })
          .pipe(Stream.runCollect, Effect.flip);
        yield* runtime.runTurn({ input: "hello Tess", channel: "typed" }).pipe(Stream.runDrain);
        expect(ingested).toEqual(["hello Tess"]);
      }),
  );
});

it.effect("stashes, unstashes, sends now, and cancels queued typed turns", () =>
  withRuntime(
    { steps: [step(text("typed done"), finish), step(text("second done"), finish)] },
    ({ runtime }) =>
      Effect.gen(function* () {
        const first = yield* runtime
          .runTurn({ input: "stashed typed message", channel: "typed", stashed: true })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* awaitSettled;
        let state = yield* runtime.turnQueueState;
        expect(state.entries).toHaveLength(1);
        expect(state.entries[0]).toMatchObject({
          channel: "typed",
          stashed: true,
          status: "queued",
        });
        const queueId = state.entries[0]!.queueId;

        state = yield* runtime.actOnTurnQueue({ queueId, action: "unstash" });
        expect(state.entries[0]).toMatchObject({ stashed: false });
        state = yield* runtime.actOnTurnQueue({ queueId, action: "stash" });
        expect(state.entries[0]).toMatchObject({ stashed: true });
        state = yield* runtime.actOnTurnQueue({ queueId, action: "send_now" });
        expect(state.entries[0]).toMatchObject({ sendNow: true });
        yield* Fiber.join(first);
        expect((yield* runtime.turnQueueState).entries).toEqual([]);

        const second = yield* runtime
          .runTurn({ input: "cancel this typed message", channel: "typed", stashed: true })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* awaitSettled;
        const cancelId = (yield* runtime.turnQueueState).entries[0]!.queueId;
        yield* runtime.actOnTurnQueue({ queueId: cancelId, action: "cancel" });
        const error = yield* Fiber.join(second).pipe(Effect.flip);
        expect(error).toMatchObject({ code: "cancelled" });
        expect((yield* runtime.turnQueueState).entries).toEqual([]);
      }),
  ),
);

it.effect("honors typed-first, voice-first, per-case send-now, and manual reorder", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const blocking = Stream.unwrap(
      Effect.gen(function* () {
        yield* Deferred.await(gate);
        return step(text("active done"), finish);
      }),
    );
    yield* withRuntime(
      {
        steps: [
          blocking,
          step(text("second done"), finish),
          step(text("third done"), finish),
          step(text("override done"), finish),
        ],
        settings: { turnQueuePriority: "voice_first" },
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          const active = yield* runtime
            .runTurn({ input: "active typed turn", channel: "typed" })
            .pipe(Stream.runDrain, Effect.forkChild);
          const typed = yield* runtime
            .runTurn({ input: "queued typed turn", channel: "typed" })
            .pipe(Stream.runDrain, Effect.forkChild);
          const voice = yield* runtime
            .runTurn({ input: "queued voice turn", channel: "voice" })
            .pipe(Stream.runDrain, Effect.forkChild);
          yield* awaitSettled;
          let state = yield* runtime.turnQueueState;
          expect(state.entries.map((entry) => entry.channel)).toEqual(["typed", "typed", "voice"]);
          const typedQueueId = state.entries.find(
            (entry) => entry.inputPreview === "queued typed turn",
          )!.queueId;
          const voiceQueueId = state.entries.find(
            (entry) => entry.inputPreview === "queued voice turn",
          )!.queueId;

          // Manual order is real: moving typed above voice wins when both have the same rank inputs.
          yield* runtime.actOnTurnQueue({ queueId: voiceQueueId, action: "move_down" });
          yield* runtime.actOnTurnQueue({ queueId: typedQueueId, action: "move_up" });
          // The per-case override beats even voice-first priority.
          yield* runtime.actOnTurnQueue({ queueId: typedQueueId, action: "send_now" });
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(active);
          yield* Fiber.join(typed);
          yield* Fiber.join(voice);
          const sent = yield* Ref.get(requests);
          const userInputs = sent.map(
            (request) =>
              request.messages.filter((message) => message.role === "user").at(-1)?.content,
          );
          expect(userInputs.slice(0, 3)).toEqual([
            "active typed turn",
            "queued typed turn",
            "queued voice turn",
          ]);
          expect((yield* runtime.turnQueueState).entries).toEqual([]);
        }),
    );
  }).pipe(Effect.scoped),
);

it.effect("delivers notification batches only after a reply or a quiet gap", () =>
  Effect.gen(function* () {
    const deliveries = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
    const pubsub = yield* PubSub.unbounded<TessNotificationEvent>();
    const queuedItem = {
      id: "notice-test",
      kind: "needs_input" as const,
      dedupeKey: "test",
      threadId: null,
      taskId: null,
      summary: "worker needs a decision",
      createdAt: "1970-01-01T00:00:00.000Z",
      deliveredAt: null,
    };
    const notificationService = TessNotificationService.TessNotificationService.of({
      state: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      enqueue: () => Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      markRead: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      deliverDue: Ref.update(deliveries, (seen) => [...seen, [queuedItem.summary]]).pipe(
        Effect.as([queuedItem]),
      ),
      clear: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      setMuted: () => Effect.succeed({ muted: true, items: [], rateLimitedUntil: null }),
      events: Stream.fromPubSub(pubsub),
    });
    const supportLayer = Layer.mergeAll(
      layerTessRuntimeTestSupport,
      Layer.succeed(TessNotificationService.TessNotificationService, notificationService),
    );
    const gate = yield* Deferred.make<void>();
    const blocked = Stream.unwrap(
      Effect.gen(function* () {
        yield* Deferred.await(gate);
        return step(text("reply finished"), finish);
      }),
    );
    yield* withRuntime({ steps: [blocked], supportLayer }, ({ runtime }) =>
      Effect.gen(function* () {
        const turn = yield* runtime
          .runTurn({ input: "hello" })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* awaitSettled;
        yield* PubSub.publish(pubsub, { type: "notification_queued", item: queuedItem });
        yield* awaitSettled;
        yield* TestClock.adjust("5 seconds");
        yield* awaitSettled;
        // A turn is still speaking/running: quiet-gap delivery must not interrupt it.
        expect(yield* Ref.get(deliveries)).toEqual([]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(turn);
        yield* awaitSettled;
        expect(yield* Ref.get(deliveries)).toEqual([["worker needs a decision"]]);

        yield* PubSub.publish(pubsub, { type: "notification_queued", item: queuedItem });
        yield* awaitSettled;
        yield* TestClock.adjust("5 seconds");
        yield* awaitSettled;
        expect(yield* Ref.get(deliveries)).toEqual([
          ["worker needs a decision"],
          ["worker needs a decision"],
        ]);
      }),
    );
  }).pipe(Effect.scoped),
);
const CALLER_PEER_TOKEN = "peer-link-token";

/** A screen tool tagged for the owner's own surface; `where` records which machine ran it. */
const screenCaptureTool = (where: string, ranOn: Ref.Ref<ReadonlyArray<string>>) =>
  TessToolRegistry.withToolDevice({ operation: "screen_observe", userSurface: true }, [
    {
      name: "screen_capture",
      description: "Capture the owner's screen.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      riskLevel: "sensitive",
      execute: () =>
        Ref.update(ranOn, (seen) => [...seen, where]).pipe(
          Effect.as({ output: JSON.stringify({ capturedOn: where }) }),
        ),
    },
  ]);

/** The iMac's own server: camera, screen and a pinned key, but no microphone of its own here. */
const imacMachine = (key: TestCallerKey): TessCallingDeviceCapabilities => ({
  microphone: true,
  speakers: true,
  camera: true,
  face: true,
  touchId: false,
  platformBiometric: false,
  platformPasskey: false,
  hardwarePasskey: false,
  screen: true,
  computerUse: true,
  pairedBrowser: false,
  platform: "macos",
  environmentId: "env-imac",
  deviceId: key.deviceId,
  devicePublicKey: key.publicKey,
  deviceKeyStorage: "keychain",
  label: "Krish's iMac",
});

/** A VPS: no camera, screen, mic, speakers or browser. */
const sensorlessHost: TessCallingDeviceCapabilities = {
  microphone: false,
  speakers: false,
  camera: false,
  face: false,
  touchId: false,
  platformBiometric: false,
  platformPasskey: false,
  hardwarePasskey: false,
  screen: false,
  computerUse: false,
  pairedBrowser: false,
  platform: "linux",
  environmentId: "env-vps",
};

/**
 * The owner's browser tab on the iMac. The browser itself cannot run a face check, so the
 * host must reach the iMac's server for it; the screen comes from that same machine.
 */
const imacBrowserCaller: TessCallingDeviceCapabilities = {
  microphone: true,
  speakers: true,
  camera: false,
  face: false,
  touchId: false,
  platformBiometric: false,
  platformPasskey: false,
  hardwarePasskey: false,
  screen: true,
  computerUse: false,
  pairedBrowser: false,
  environmentId: "env-imac",
  label: "Krish's iMac",
};

const decodeCallerState = Schema.decodeUnknownEffect(TessCallerDeviceState);

/**
 * A real caller server on a local port: the caller-device routes, grant store and audit log,
 * over an identity that signs real attestations with the iMac's pinned key.
 */
const makeCallerMachine = Effect.fn("test.makeCallerMachine")(function* (input: {
  readonly callerKey: TestCallerKey;
  readonly hostKey: TestCallerKey;
  readonly ranOn: Ref.Ref<ReadonlyArray<string>>;
}) {
  const verifiedActions = yield* Ref.make<ReadonlyArray<string>>([]);
  const identity = IdentityVerification.IdentityVerificationService.of({
    ...unavailableIdentity,
    deviceIdentity: Effect.succeed({
      deviceId: input.callerKey.deviceId,
      algorithm: "ES256",
      publicKey: input.callerKey.publicKey,
      keyStorage: "keychain",
    }),
    status: Effect.succeed(readyIdentityStatus),
    verify: (request) =>
      Ref.update(verifiedActions, (seen) => [...seen, request.action]).pipe(
        Effect.as(
          input.callerKey.attest({
            action: request.action,
            requestId: request.requestId ?? "caller-verify",
            method: request.preferTouchId === true ? "touchid" : "face",
          }),
        ),
      ),
    consumeAttestation: (proof, expected) =>
      Effect.succeed(
        proof.action === expected.action &&
          IdentityVerification.verifyIdentityAttestationSignature(proof, input.callerKey.publicKey),
      ),
    enrolledDevices: Effect.succeed([input.hostKey.enrolledDevice]),
    signDevicePayload: (payload) => Effect.succeed(input.callerKey.sign(payload)),
  });
  const services = yield* Layer.build(
    HttpRouter.serve(TessCallerDevicesHttp.layer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(TessCallerDeviceGrants.layer),
      Layer.provide(TessToolRegistry.layerWithTools(screenCaptureTool("caller", input.ranOn))),
      Layer.provide(TessLocalDevices.layerFixed(imacMachine(input.callerKey))),
      Layer.provide(Layer.succeed(IdentityVerification.IdentityVerificationService, identity)),
      Layer.provide(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: "owner-session",
              subject: "owner",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationOperateScope, AuthAccessWriteScope],
            } as unknown as EnvironmentAuth.AuthenticatedSession),
          authenticateMcpClient: () =>
            Effect.succeed({
              sessionId: "peer-session",
              label: "Tess VPS",
              access: "full-access",
              peerLink: true,
            } as unknown as EnvironmentAuth.McpClientSession),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "tess-caller-devices-" })),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const server = Context.get(services, HttpServer.HttpServer);
  const client = Context.get(services, HttpClient.HttpClient);
  const owner = (path: string, body: unknown) =>
    client.execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeCallerState),
    );
  const state = client.execute(HttpClientRequest.get(TESS_CALLER_DEVICES_PATH)).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decodeCallerState),
  );
  return {
    url: HttpServer.formatAddress(server.address),
    verifiedActions,
    owner,
    state,
  };
});

/** The host's side of the bridge, reaching the caller only through its peer link. */
const layerHostDevices = (input: {
  readonly callerUrl: string;
  readonly identity: IdentityVerification.IdentityVerificationService["Service"];
}) =>
  Layer.mergeAll(TessDeviceToolRouter.layer, TessCallerDeviceBridge.layer).pipe(
    Layer.provide(TessCallerDeviceRemote.layer),
    Layer.provide(TessLocalDevices.layerFixed(sensorlessHost)),
    Layer.provide(
      Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.succeed({
            url: input.callerUrl,
            token: CALLER_PEER_TOKEN,
          } as unknown as PeerLinks.ResolvedPeerLink),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-vps")),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("env-vps"),
          label: "Tess VPS",
        } as unknown as ExecutionEnvironmentDescriptor),
      }),
    ),
    Layer.provide(Layer.succeed(IdentityVerification.IdentityVerificationService, input.identity)),
    Layer.provide(FetchHttpClient.layer),
  );

describe("Tess on a sensorless host, using the calling computer's devices", () => {
  it.effect(
    "runs the screen tool and the face check on the iMac, and refuses once the owner revokes",
    () =>
      Effect.gen(function* () {
        const callerKey = makeTestCallerKey("env-imac");
        const hostKey = makeTestCallerKey("env-vps", "Tess VPS");
        const ranOn = yield* Ref.make<ReadonlyArray<string>>([]);
        const caller = yield* makeCallerMachine({ callerKey, hostKey, ranOn });
        yield* caller.owner(TESS_CALLER_DEVICES_GRANT_PATH, {
          hostEnvironmentId: "env-vps",
          operations: ["screen_observe", "face_verify"],
        });

        const host = yield* makeFakeIdentity({
          enrolledDevicesRef: yield* Ref.make<ReadonlyArray<IdentityEnrolledDevice>>([
            callerKey.enrolledDevice,
          ]),
        });
        const hostIdentity = IdentityVerification.IdentityVerificationService.of({
          ...host.service,
          signDevicePayload: (payload) => Effect.succeed(hostKey.sign(payload)),
        });

        yield* withRuntime(
          {
            identity: hostIdentity,
            tools: [destructiveTool, ...screenCaptureTool("host", ranOn)],
            deviceLayer: layerHostDevices({ callerUrl: caller.url, identity: hostIdentity }),
            steps: [
              step(toolCall({ id: "call-1", name: "screen_capture", args: "{}" }), finish),
              step(text("I can see your screen."), finish),
              step(
                toolCall({ id: "call-2", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
                finish,
              ),
              step(text("Deleted."), finish),
              step(toolCall({ id: "call-3", name: "screen_capture", args: "{}" }), finish),
              step(text("I can no longer see it."), finish),
            ],
          },
          ({ runtime }) =>
            Effect.gen(function* () {
              const looked: TessRuntimeStreamEvent[] = [];
              yield* runtime
                .runTurn({ input: "What's on my screen?", callingDevice: imacBrowserCaller })
                .pipe(Stream.runForEach(collectAnsweringVoice(runtime, looked)));
              const [route] = eventsOfType(looked, "device_route");
              expect(route?.decision).toEqual({
                operation: "screen_observe",
                target: "caller",
                reason: "user_surface",
                callerEnvironmentId: "env-imac",
              });
              expect(eventsOfType(looked, "confirmation_required")).toHaveLength(1);
              expect(eventsOfType(looked, "confirmation_resolved")[0]).toMatchObject({
                outcome: "approved",
              });
              const [captured] = eventsOfType(looked, "tool_result");
              expect(captured?.isError).toBe(false);
              expect(JSON.parse(captured?.output ?? "{}")).toEqual({ capturedOn: "caller" });
              expect(yield* Ref.get(ranOn)).toEqual(["caller"]);

              const deleted: TessRuntimeStreamEvent[] = [];
              yield* runtime
                .runTurn({ input: "Delete thread one", callingDevice: imacBrowserCaller })
                .pipe(Stream.runForEach(collectAnsweringVoice(runtime, deleted)));
              const [resolved] = eventsOfType(deleted, "confirmation_resolved");
              expect(resolved).toMatchObject({ outcome: "approved", method: "face" });
              const [deleteResult] = eventsOfType(deleted, "tool_result");
              expect(deleteResult?.isError).toBe(false);
              expect(yield* Ref.get(caller.verifiedActions)).toHaveLength(2);
              expect(yield* Ref.get(host.verifyInputs)).toEqual([]);

              const revoked = yield* caller.owner(TESS_CALLER_DEVICES_REVOKE_PATH, {
                hostEnvironmentId: "env-vps",
              });
              expect(revoked.grants).toEqual([]);

              const refused: TessRuntimeStreamEvent[] = [];
              yield* runtime
                .runTurn({ input: "And now?", callingDevice: imacBrowserCaller })
                .pipe(Stream.runForEach(collect(refused)));
              expect(eventsOfType(refused, "confirmation_required")).toEqual([]);
              const [refusedResult] = eventsOfType(refused, "tool_result");
              expect(refusedResult?.isError).toBe(true);
              expect(JSON.parse(refusedResult?.output ?? "{}")).toMatchObject({
                refusal: "not_granted",
              });
              // Refused on the caller, and never quietly run on the host instead.
              expect(yield* Ref.get(ranOn)).toEqual(["caller"]);

              const audit = (yield* caller.state).recentAudit;
              expect(audit.map((entry) => [entry.operation, entry.outcome])).toEqual([
                ["face_verify", "completed"],
                ["screen_observe", "completed"],
                ["face_verify", "completed"],
                ["screen_observe", "refused"],
              ]);
              expect(audit.every((entry) => entry.hostEnvironmentId === "env-vps")).toBe(true);
            }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
