import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  AuthOrchestrationReadScope,
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_PATH,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthTessVoiceScope,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  EnvironmentId,
  emptyTessEntityPortableState,
  TessConnectorListResponse,
  TessConnectorMutationResponse,
  type TessRuntimeEffectiveRoleModel,
  type TessRuntimeRoleModels,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_BRAIN_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
  TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
  TESS_RUNTIME_INTENT_PATH,
  TESS_RUNTIME_LIVE_DISMISS_PATH,
  TESS_RUNTIME_LIVE_ENABLED_PATH,
  TESS_RUNTIME_LIVE_EVENTS_PATH,
  TESS_RUNTIME_LIVE_PATH,
  TESS_RUNTIME_LIVE_RESTORE_PATH,
  TESS_RUNTIME_MEMORY_PATH,
  TESS_RUNTIME_MEMORY_EXPORT_PATH,
  TESS_RUNTIME_CAPABILITIES_PATH,
  TESS_RUNTIME_MEMORY_CORRECT_PATH,
  TESS_RUNTIME_PERSONAL_MEMORY_PATH,
  TESS_RUNTIME_DREAMS_PATH,
  TESS_RUNTIME_POLICY_PATH,
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  TESS_RUNTIME_PROFILE_PATH,
  TESS_RUNTIME_PROFILE_RESET_PATH,
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
  TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
  TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
  TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
  TESS_RUNTIME_CONNECTORS_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_ROLE_MODELS_PATH,
  TESS_RUNTIME_SESSION_EVENTS_PATH,
  TESS_RUNTIME_SESSION_MAINTAIN_PATH,
  TESS_RUNTIME_SESSION_RESPOND_PATH,
  TESS_RUNTIME_SESSIONS_PATH,
  TESS_RUNTIME_SESSION_READ_PATH,
  TESS_RUNTIME_SESSION_DELETE_PATH,
  TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH,
  TESS_RUNTIME_ACTIVITY_PATH,
  TESS_RUNTIME_ACTIVITY_LIST_PATH,
  TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
  TESS_RUNTIME_ACTIVITY_RESUME_PATH,
  TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_DELETE_PATH,
  TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
  TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TESS_RSI_APPROVAL_DECISION_PATH,
  TESS_RSI_APPROVAL_PAGE_PATH,
  TESS_RSI_CAPABILITIES_PATH,
  TESS_RSI_CYCLE_PATH,
  TESS_RSI_KILL_SWITCH_PATH,
  TESS_RSI_ROLLBACK_PATH,
  TESS_RSI_STATUS_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_ENTITY_AUTH_CHALLENGE_PATH,
  TESS_ENTITY_AUTH_REGISTER_PATH,
  TESS_ENTITY_AUTH_VERIFY_PATH,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_PIN_PATH,
  TESS_ENTITY_LOG_PATH,
  TESS_ENTITY_EVENTS_PATH,
  TESS_ENTITY_PEER_PIN_PATH,
  TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH,
  TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessEntityAuthService from "./entity/TessEntityAuthService.ts";
import * as TessEntityService from "./entity/TessEntityService.ts";
import * as TessEntityTransport from "./entity/TessEntityTransport.ts";
import * as GitHubAppBroker from "../github/GitHubAppBroker.ts";
import * as TessMachineSetupServiceModule from "./TessMachineSetupService.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessConnectorService from "./TessConnectorService.ts";
import { ProviderCredentialSync } from "../provider/ProviderCredentialSyncService.ts";
import * as TessHttp from "./http.ts";
import * as TessKernel from "./TessKernelService.ts";
import { TESS_OWNER_MEMORY_SCOPE } from "./TessMemoryService.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import { makeTessRuntimeTestSupport } from "./testSupport.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessDeviceToolRouter from "./callerDevices/TessDeviceToolRouter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";
import * as TessRsiService from "./rsi/TessRsiService.ts";
import * as TessMind from "./mind/TessMindService.ts";

interface Reply {
  /** One model response's SSE frames, as the provider would send them. */
  readonly frames: ReadonlyArray<unknown>;
  /** Leaves the response open, as a model that is still generating. */
  readonly holdOpen?: boolean;
}

const sseBody = (frames: ReadonlyArray<unknown>) =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const delta = (content: string) => ({ choices: [{ delta: { content } }] });
const callDelta = (name: string, args: string) => ({
  choices: [
    { delta: { tool_calls: [{ index: 0, id: "call-1", function: { name, arguments: args } }] } },
  ],
});
const finished = { choices: [{ delta: {}, finish_reason: "stop" }] };
const decodeBearerExpiry = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Number })),
);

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
  describeConfirmation: (args) => `Delete thread ${String(args.threadId)}?`,
  execute: (args) =>
    Effect.succeed({ output: JSON.stringify({ deleted: true, threadId: args.threadId }) }),
};

const unavailableIdentityStatus = {
  supported: false,
  platform: "darwin",
  helperAvailable: false,
  enrolled: false,
  cameraPermission: "unknown" as const,
  cameraAvailable: false,
  touchIdAvailable: false,
  modelAvailable: false,
  settings: { similarityThreshold: 0.68, touchIdFallbackEnabled: true },
  lockedUntil: null,
};

// Routes do not camera-test here: this is a deterministic already-verified face attestation.
const layerFacePassIdentity = Layer.succeed(
  IdentityVerification.IdentityVerificationService,
  IdentityVerification.IdentityVerificationService.of({
    status: Effect.succeed(unavailableIdentityStatus),
    enroll: () => Effect.succeed({ status: unavailableIdentityStatus, enrolled: false }),
    verify: (input) =>
      Effect.succeed({
        verified: true as const,
        requestId: input.requestId ?? "identity-request-test",
        attestationId: `attestation-${input.requestId ?? "test"}`,
        method: "face" as const,
        action: input.action,
        nonce: "nonce-test",
        confidence: 0.91,
        verifiedAt: "2026-12-03T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        signature: "signature-test",
      }),
    reset: Effect.succeed({ status: unavailableIdentityStatus, reset: false }),
    cancel: (input) => Effect.succeed({ requestId: input.requestId, cancelled: false }),
    subscribe: Effect.succeed(Stream.empty),
    subscribeEvents: Effect.succeed(Stream.empty),
    consumeAttestation: () => Effect.succeed(true),
    deviceIdentity: Effect.succeed({
      deviceId: "test-device",
      algorithm: "ES256" as const,
      publicKey: "test-public-key",
      keyStorage: "software_file" as const,
    }),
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
      Effect.succeed({
        deviceId: "fake-device",
        publicKey: "fake-key",
        signature: "fake-signature",
      }),
  }),
);
const testRoleModels = (
  brain: Omit<TessRuntimeEffectiveRoleModel, "inherited">,
  overrides: Partial<Omit<TessRuntimeRoleModels, "brain">> = {},
): TessRuntimeRoleModels => {
  const inherited = { ...brain, inherited: true };
  return {
    brain: { ...brain, inherited: false },
    dreaming: overrides.dreaming ?? inherited,
    selfImprovementScout: overrides.selfImprovementScout ?? inherited,
    selfImprovementResearcher: overrides.selfImprovementResearcher ?? inherited,
    selfImprovementReviewer: overrides.selfImprovementReviewer ?? inherited,
    evalJudge: overrides.evalJudge ?? inherited,
  };
};

const testBrainCore = {
  providerMode: "openai-compatible" as const,
  providerInstanceId: "",
  model: "test-model",
};

const layerAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  peerAccess: AuthMcpClientAccess = "full-access",
  peerEnvironmentId?: string,
) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("session-1"),
        subject: "test-client",
        method: "bearer-access-token" as const,
        scopes,
      }),
    authenticateMcpClient: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("peer-session-1"),
        label: "linked test host",
        access: peerAccess,
        peerLink: true,
        ...(peerEnvironmentId === undefined
          ? {}
          : { peerEnvironmentId: EnvironmentId.make(peerEnvironmentId) }),
      }),
  });

const layerUnauthenticated = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError()),
  authenticateMcpClient: () => Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError()),
});

const layerEntityTransportTest = Layer.succeed(
  TessEntityTransport.TessEntityTransport,
  TessEntityTransport.TessEntityTransport.of({
    heartbeat: () => Effect.succeed({ receivedAtMs: 0, processingMs: 0 }),
    writeLease: () => Effect.succeed({ accepted: true, highestGeneration: 0, reason: null }),
    writePin: () => Effect.succeed({ accepted: true, highestRevision: 0, reason: null }),
    writeMembership: () => Effect.succeed({ accepted: true, highestEpoch: 0, reason: null }),
    installSnapshot: () => Effect.void,
    appendChanges: () => Effect.void,
    changesSince: () =>
      Effect.succeed({
        snapshot: {
          sequence: 0,
          generation: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          sourceHostId: "test-host",
          state: emptyTessEntityPortableState,
        },
        changes: [],
      }),
    mergeOfflineChanges: () =>
      Effect.succeed({ accepted: true, mergedSequence: null, reason: null }),
    activate: () => Effect.void,
    deactivate: () => Effect.void,
    prepareSecretHandoff: () =>
      Effect.fail(
        new TessEntityTransport.TessEntityTransportError({
          hostId: "test-host",
          operation: "prepareSecretHandoff",
          detail: "not implemented in the HTTP route test transport",
        }),
      ),
    receiveSecretHandoff: () =>
      Effect.fail(
        new TessEntityTransport.TessEntityTransportError({
          hostId: "test-host",
          operation: "receiveSecretHandoff",
          detail: "not implemented in the HTTP route test transport",
        }),
      ),
    machineSetup: () =>
      Effect.fail(
        new TessEntityTransport.TessEntityTransportError({
          hostId: "test-host",
          operation: "machineSetup",
          detail: "not implemented in the HTTP route test transport",
        }),
      ),
  }),
);

const layerEntityTest = (stateDir: string) =>
  TessEntityService.layerWithConfig({
    stateDir,
    localHost: {
      hostId: "test-host",
      environmentId: null,
      kind: "other",
      label: "Test host",
      urls: [],
      capabilities: {
        microphone: false,
        camera: false,
        screen: false,
        touchId: false,
        localModels: false,
        foregroundComputerControl: false,
        backgroundWorkspace: true,
        visibleBrowser: false,
        headlessBrowser: true,
        workers: true,
      },
    },
    leaseDurationMs: 30_000,
    heartbeatIntervalMs: 5_000,
  }).pipe(
    Layer.provide(TessEntityService.layerEmptyStateProvider),
    Layer.provide(layerEntityTransportTest),
  );

/** A provider that speaks the OpenAI streaming shape, one scripted response per call. */
const layerProvider = (replies: ReadonlyArray<Reply>) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const remaining = yield* Effect.sync(() => [...replies]);
      return HttpClient.make((request) => {
        const reply = remaining.shift();
        if (reply === undefined) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("no more replies", { status: 500 })),
          );
        }
        const body = new TextEncoder().encode(sseBody(reply.frames));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            if (reply.holdOpen !== true) controller.close();
          },
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        );
      });
    }),
  );

type StreamEvent = Record<string, unknown> & { readonly type: string };

const decodeConnectorList = Schema.decodeUnknownSync(TessConnectorListResponse);
const decodeConnectorMutation = Schema.decodeUnknownSync(TessConnectorMutationResponse);

/** Reads `data:` frames from a turn response, one call at a time. */
const readSse = (response: Response) => {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<StreamEvent | null> => {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice("data: ".length);
        if (data === undefined) continue;
        return JSON.parse(data) as StreamEvent;
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return { next };
};

interface Served {
  readonly call: (path: string, init?: RequestInit) => Promise<Response>;
  readonly tracesPath: string;
  readonly readMemories: Effect.Effect<
    ReadonlyArray<{
      readonly text: string;
      readonly subject: string;
      readonly provenance: string;
    }>
  >;
}

const withServer = <A, E>(
  input: {
    readonly replies: ReadonlyArray<Reply>;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly auth?: EnvironmentAuth.EnvironmentAuth["Service"];
    readonly enabled?: boolean;
    readonly unauthenticated?: boolean;
    readonly peerAccess?: AuthMcpClientAccess;
    readonly providerSync?: Partial<ProviderCredentialSync["Service"]>;
    readonly peerEnvironmentId?: string;
    readonly refuseOwnerPresence?: boolean;
    readonly captureMemories?: boolean;
    readonly entityStandby?: boolean;
    readonly activity?: Partial<
      TessActivityAwarenessService.TessActivityAwarenessService["Service"]
    >;
  },
  body: (served: Served) => Effect.Effect<A, E, FileSystem.FileSystem>,
): Effect.Effect<A, E | PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-http-" });
    const tracesPath = `${directory}/traces.jsonl`;
    const localConfig = ServerConfig.layerTest(directory, { prefix: "tess-http-mind-" });
    const kernel =
      input.captureMemories === true
        ? Context.get(
            yield* Layer.build(
              TessKernel.layer.pipe(Layer.provide(localConfig), Layer.provide(NodeServices.layer)),
            ),
            TessKernel.TessKernelService,
          )
        : null;
    const mindLayer =
      kernel === null
        ? Layer.empty
        : TessMind.layer.pipe(
            Layer.provide(Layer.succeed(TessKernel.TessKernelService, kernel)),
            Layer.provide(localConfig),
            Layer.provide(NodeServices.layer),
          );
    const identityLayer =
      input.refuseOwnerPresence === true
        ? Layer.effect(
            IdentityVerification.IdentityVerificationService,
            Effect.map(IdentityVerification.IdentityVerificationService, (identity) => ({
              ...identity,
              consumeAttestation: () => Effect.succeed(false),
            })),
          ).pipe(Layer.provide(layerFacePassIdentity))
        : layerFacePassIdentity;
    const layerNotifications = Layer.succeed(TessNotificationService.TessNotificationService, {
      state: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      enqueue: () => Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      markRead: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      deliverDue: Effect.succeed([]),
      clear: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      setMuted: (muted) => Effect.succeed({ muted, items: [], rateLimitedUntil: null }),
      events: Stream.empty,
    });
    const layerPrivacy = Layer.mock(TessPrivacyService.TessPrivacyService)({});
    const layerRuntime = TessRuntimeService.layer.pipe(
      Layer.provide(mindLayer),
      Layer.provide(Layer.mock(TessDeviceToolRouter.TessDeviceToolRouter)({})),
      Layer.provide(TessModelClient.layer),
      Layer.provide(
        TessToolRegistry.layerWithTools([
          TessToolRegistry.makeGetCurrentTimeTool(),
          destructiveTool,
        ]),
      ),
      Layer.provide(TessTraceRecorder.layerWithPath(tracesPath)),
      Layer.provideMerge(TessSessionArchiveService.layerWithDirectory(`${directory}/archives`)),
      // The idle window the session routes drive, and a driver that never opens a CLI here.
      Layer.provide(
        TessSessionLifecycle.layerWithConfig(
          Effect.succeed({ inactivityTimeoutMs: 900_000, endPromptGraceMs: 25_000 }),
        ),
      ),
      Layer.provideMerge(
        Layer.mock(TessBrainService.TessBrainService)({
          catalog: Effect.succeed({
            brain: {
              providerMode: "openai-compatible",
              providerInstanceId: "",
              model: "test-model",
              automatic: false,
            },
            roleModels: testRoleModels(testBrainCore),
            providers: [],
          }),
          setBrain: (selection) =>
            Effect.succeed({
              brain: {
                providerMode: selection.providerMode,
                providerInstanceId: selection.providerInstanceId ?? "",
                model: selection.model ?? "test-model",
                automatic: false,
              },
              roleModels: testRoleModels(testBrainCore),
              providers: [],
            }),
          setRoleModel: (request) =>
            Effect.succeed({
              brain: {
                providerMode: "openai-compatible",
                providerInstanceId: "",
                model: "test-model",
                automatic: false,
              },
              roleModels: testRoleModels(
                testBrainCore,
                request.selection === null
                  ? {}
                  : {
                      [request.role]: {
                        providerMode: "subscription-cli" as const,
                        providerInstanceId: request.selection.instanceId,
                        model: request.selection.model,
                        inherited: false,
                      },
                    },
              ),
              providers: [],
            }),
          resolveConfig: (config) => Effect.succeed(config),
        }),
      ),
      Layer.provide(
        TessSubscriptionAdapter.layerWithDriver({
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
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest({
          tessRuntime: {
            enabled: input.enabled ?? true,
            providerMode: "openai-compatible",
            baseUrl: "https://api.test/v1",
            model: "test-model",
            fastModel: "test-fast-model",
          },
        }),
      ),
      Layer.provide(layerNotifications),
      Layer.provide(layerPrivacy),
      Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
      Layer.provide(layerFacePassIdentity),
    );
    const layerRoutes = TessHttp.layer.pipe(
      Layer.provide(
        input.providerSync ? Layer.mock(ProviderCredentialSync)(input.providerSync) : Layer.empty,
      ),
      Layer.provideMerge(
        input.entityStandby === true
          ? layerEntityTest(directory)
          : Layer.effectDiscard(
              TessEntityService.TessEntityService.pipe(
                Effect.flatMap((entity) => entity.recoverNow),
                Effect.orDie,
              ),
            ).pipe(Layer.provideMerge(layerEntityTest(directory))),
      ),
      Layer.provideMerge(TessEntityAuthService.layerWithStateDir(directory)),
      Layer.provideMerge(layerRuntime),
      Layer.provideMerge(TessConnectorService.layerTest()),
      Layer.provideMerge(
        makeTessRuntimeTestSupport(
          input.activity === undefined ? undefined : { activity: input.activity },
        ),
      ),
      Layer.provideMerge(TessRsiService.layer(`${directory}/rsi`)),
      Layer.provideMerge(layerNotifications),
      Layer.provideMerge(layerPrivacy),
      Layer.provideMerge(
        input.auth
          ? Layer.succeed(EnvironmentAuth.EnvironmentAuth, input.auth)
          : input.unauthenticated === true
            ? layerUnauthenticated
            : layerAuth(
                input.scopes ?? [
                  AuthOrchestrationOperateScope,
                  AuthSettingsWriteScope,
                  AuthAccessWriteScope,
                ],
                input.peerAccess,
                input.peerEnvironmentId,
              ),
      ),
      Layer.provideMerge(layerProvider(input.replies)),
      // Entity routes capture host services at layer build; the peer/pair/tailscale paths
      // are not exercised here, so the env/link/spawner entries are inert.
      Layer.provideMerge(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          identityLayer,
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(TessMachineSetupServiceModule.TessMachineSetupService)({}),
          Layer.mock(GitHubAppBroker.GitHubAppBroker)({
            allow: () => Effect.void,
            revoke: () => Effect.void,
            reset: () => Effect.void,
            installUrl: () => Effect.succeedNone,
            begin: () => Effect.die("unused"),
            complete: () => Effect.die("unused"),
            issue: () => Effect.die("unused"),
          }),
        ),
      ),
      Layer.provideMerge(layerEntityTransportTest),
      // Needs the FileSystem from NodeServices above, so it cannot sit in the same mergeAll.
      Layer.provideMerge(ServerConfig.layerTest(directory, { prefix: "tess-http-entity-" })),
      // `toWebHandler` builds its layer up front, so the handler carries its own host services.
      Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
    );
    const served = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (current) => Effect.promise(() => current.dispose()),
    );
    const context = yield* Layer.build(NodeServices.layer);
    return yield* body({
      call: (path, init) => served.handler(new Request(`http://localhost${path}`, init), context),
      tracesPath,
      readMemories:
        kernel?.run((stores) => stores.memory.list(TESS_OWNER_MEMORY_SCOPE)).pipe(Effect.orDie) ??
        Effect.succeed([]),
    }).pipe(Effect.provide(NodeFileSystem.layer));
  }).pipe(
    Effect.scoped,
    // The route handler only needs the host services its trace log and temp folder use.
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const postJson = (path: string, body: unknown, call: Served["call"]) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const readAll = async (response: Response): Promise<ReadonlyArray<StreamEvent>> => {
  const stream = readSse(response);
  const events: StreamEvent[] = [];
  for (;;) {
    const event = await stream.next();
    if (event === null) return events;
    events.push(event);
  }
};

describe("Tailscale Tess discovery", () => {
  it("prefers MagicDNS HTTPS and never probes a raw tailnet address", () => {
    expect(
      TessHttp.tailscaleTessProbeBaseUrls({
        tailscaleName: "paperclip-vps.tail56a61a.ts.net.",
      }),
    ).toEqual([
      "https://paperclip-vps.tail56a61a.ts.net",
      "http://paperclip-vps.tail56a61a.ts.net:3773",
      "http://paperclip-vps.tail56a61a.ts.net:13773",
    ]);
  });

  it("limits probing to configured ports when TESS_ENTITY_TAILSCALE_PROBE_PORTS is set", () => {
    expect(
      TessHttp.tailscaleTessProbeBaseUrls(
        { tailscaleName: "paperclip-vps.tail56a61a.ts.net." },
        "18773, 443, invalid, 18773",
      ),
    ).toEqual([
      "http://paperclip-vps.tail56a61a.ts.net:18773",
      "https://paperclip-vps.tail56a61a.ts.net",
    ]);
  });
});

describe("provider sign-in routes", () => {
  const key = { kty: "OKP", crv: "X25519", x: "test-public-key" } as const;
  const envelope = {
    handoffId: "handoff",
    ephemeralPublicKey: key,
    nonceBase64: "nonce",
    ciphertextBase64: "encrypted",
    tagBase64: "tag",
  };
  const account = { instanceId: "test-instance", driver: "mistral" };

  it.effect("passes the posted envelope and authenticated sender to the receiver", () =>
    withServer(
      {
        replies: [],
        peerEnvironmentId: "env-caller",
        providerSync: {
          peerPrepare: (sender) => {
            expect(sender).toBe("env-caller");
            return Effect.succeed({
              handoffId: envelope.handoffId,
              publicKey: key,
              acceptsSignIns: false,
            });
          },
          peerReceive: (payload, sender) => {
            expect(payload).toEqual(envelope);
            expect(sender).toEqual({ environmentId: "env-caller", sessionId: "peer-session-1" });
            return Effect.succeed({ results: [] });
          },
        },
      },
      ({ call }) =>
        Effect.gen(function* () {
          const ready = yield* Effect.promise(() =>
            postJson(PROVIDER_SYNC_PEER_PREPARE_PATH, {}, call),
          );
          expect(ready.status).toBe(200);
          expect(yield* Effect.promise(() => ready.json())).toMatchObject({
            acceptsSignIns: false,
          });
          const sent = yield* Effect.promise(() =>
            postJson(PROVIDER_SYNC_PEER_APPLY_PATH, envelope, call),
          );
          expect(sent.status).toBe(200);
          expect(yield* Effect.promise(() => sent.json())).toEqual({ results: [] });
        }),
    ),
  );

  it.effect("accepts a single exact account and refuses malformed or driver-wide pulls", () =>
    withServer(
      {
        replies: [],
        peerEnvironmentId: "env-caller",
        providerSync: {
          handlePeerSyncRequest: (sender, request) => {
            expect(sender).toBe("env-caller");
            expect(request).toEqual(account);
            return Effect.succeed({ accepted: true, completed: true });
          },
        },
      },
      ({ call }) =>
        Effect.gen(function* () {
          const legacy = yield* Effect.promise(() =>
            postJson(PROVIDER_SYNC_PEER_REQUEST_PATH, { drivers: ["mistral"] }, call),
          );
          expect(legacy.status).toBe(400);
          expect(yield* Effect.promise(() => legacy.json())).toMatchObject({
            error: "instance_required",
          });
          const pull = (body: unknown) =>
            Effect.promise(() => postJson(PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH, body, call));
          expect((yield* pull({ driver: "mistral" })).status).toBe(400);
          expect((yield* pull(JSON.stringify(account))).status).toBe(400);
          const sent = yield* pull(account);
          expect(sent.status).toBe(200);
          expect(yield* Effect.promise(() => sent.json())).toEqual({
            accepted: true,
            completed: true,
          });
        }),
    ),
  );

  it.effect("requires a named full-access peer before accepting a transfer", () =>
    withServer(
      { replies: [], peerEnvironmentId: "env-caller", peerAccess: "auto", providerSync: {} },
      ({ call }) =>
        Effect.gen(function* () {
          for (const [route, body] of [
            [PROVIDER_SYNC_PEER_APPLY_PATH, envelope],
            [PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH, account],
          ] as const) {
            const res = yield* Effect.promise(() => postJson(route, body, call));
            expect(res.status).toBe(403);
          }
        }),
    ),
  );
});

describe("Tess runtime routes", () => {
  it.effect(
    "accepts turns after a day of engine uptime and refuses the token as soon as it exits",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const clock = yield* Clock.Clock;
        let running = true;
        const issue = {
          subject: "tess-voice-sidecar",
          scopes: [AuthTessVoiceScope],
          ttl: Duration.hours(24),
          voiceProcessRunning: () => running,
        };
        const { token } = yield* auth.issueSession(issue);
        const [payload] = token.split(".", 1);
        const { exp } = decodeBearerExpiry(
          Buffer.from(payload ?? "", "base64url").toString("utf8"),
        );
        expect(exp).toBeLessThanOrEqual(clock.currentTimeMillisUnsafe());
        yield* withServer(
          {
            auth: {
              ...auth,
              authenticateHttpRequest: (request) =>
                auth
                  .authenticateHttpRequest(request)
                  .pipe(Effect.provideService(Clock.Clock, clock)),
            },
            replies: [
              { frames: [delta("First reply."), finished] },
              { frames: [delta("Still listening."), finished] },
            ],
          },
          ({ call }) =>
            Effect.gen(function* () {
              const turn = () =>
                call(TESS_RUNTIME_TURN_PATH, {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ input: "Hello Tess", channel: "voice" }),
                });
              const initial = yield* Effect.promise(turn);
              expect(initial.status).toBe(200);
              yield* Effect.promise(() => readAll(initial));

              yield* TestClock.adjust("25 hours");
              const later = yield* Effect.promise(turn);
              expect(later.status).toBe(200);
              yield* Effect.promise(() => readAll(later));

              running = false;
              const afterExit = yield* Effect.promise(turn);
              expect(afterExit.status).toBe(401);
            }),
        );
      }).pipe(
        Effect.provide(
          EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(Sqlite.layerMemory),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "tess-voice-auth-test-" }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );

  it.effect("reports the runtime's status to an authenticated client", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_STATUS_PATH));
        expect(response.status).toBe(200);
        const status = (yield* Effect.promise(() => response.json())) as Record<string, unknown>;
        expect(status).toMatchObject({
          enabled: true,
          configured: true,
          providerMode: "openai-compatible",
          model: "test-model",
          fastModel: "test-fast-model",
          activeTurnId: null,
          messageCount: 0,
          pendingConfirmations: [],
          subscription: {
            providerInstanceId: "",
            model: "test-model",
            ready: false,
            warmSessionCount: 0,
          },
          session: {
            sessionId: "default",
            state: "active",
            maintainSession: false,
            idleMs: 0,
            inactivityTimeoutMs: 900_000,
            endPromptGraceMs: 25_000,
            promptExpiresAt: null,
          },
        });
        expect(status.toolNames).toContain("get_current_time");
      }),
    ),
  );

  it.effect("serves replica memory reads while refusing writes without a lease", () =>
    withServer({ replies: [], entityStandby: true }, ({ call }) =>
      Effect.gen(function* () {
        const read = yield* Effect.promise(() => call(TESS_RUNTIME_MEMORY_PATH));
        expect(read.status).toBe(200);
        const write = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_MEMORY_PATH, { text: "standby write" }, call),
        );
        expect(write.status).toBe(409);
        expect(yield* Effect.promise(() => write.json())).toMatchObject({ error: "not_active" });
      }),
    ),
  );

  it.effect("serves memory, intent, and proactive capability routes", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const saved = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_MEMORY_PATH, { text: "Krish likes concise answers" }, call),
        );
        expect(saved.status).toBe(200);
        expect(yield* Effect.promise(() => saved.json())).toEqual({ id: "memory-test" });
        const corrected = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_MEMORY_CORRECT_PATH,
            { id: "memory-test", text: "coffee", provenance: "synthetic:1", expectedRevision: 1 },
            call,
          ),
        );
        expect(yield* Effect.promise(() => corrected.json())).toEqual({ id: "memory-corrected" });
        const memories = yield* Effect.promise(() =>
          call(`${TESS_RUNTIME_MEMORY_PATH}?query=concise`),
        );
        expect(memories.status).toBe(200);
        expect(yield* Effect.promise(() => memories.json())).toEqual({ memories: [] });
        const personal = yield* Effect.promise(() => call(TESS_RUNTIME_PERSONAL_MEMORY_PATH));
        expect(yield* Effect.promise(() => personal.json())).toEqual({
          card: { text: "", bytes: 0 },
          aliases: [],
          neverSay: [],
        });
        const invalidPersonal = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_PERSONAL_MEMORY_PATH,
            {
              type: "alias_add",
              phrase: "that",
              entityId: "project:a",
              scope: "global",
              subject: "guest:",
              sourceId: "one",
            },
            call,
          ),
        );
        expect(invalidPersonal.status).toBe(400);
        const validPersonal = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PERSONAL_MEMORY_PATH, { type: "alias_remove", id: "one" }, call),
        );
        expect(validPersonal.status).toBe(200);
        const exported = yield* Effect.promise(() => call(TESS_RUNTIME_MEMORY_EXPORT_PATH));
        expect(exported.status).toBe(200);
        expect(yield* Effect.promise(() => exported.json())).toMatchObject({
          memories: [],
          personalMemory: { card: { text: "", bytes: 0 }, aliases: [], neverSay: [] },
        });
        const capabilities = yield* Effect.promise(() => call(TESS_RUNTIME_CAPABILITIES_PATH));
        expect(capabilities.status).toBe(200);
        const capabilityBody = yield* Effect.promise(() => capabilities.json());
        expect(JSON.stringify(capabilityBody)).toContain("memory.export");
        expect(JSON.stringify(capabilityBody)).toContain("dreams.run_cancel");
        const dreams = yield* Effect.promise(() => call(TESS_RUNTIME_DREAMS_PATH));
        expect(yield* Effect.promise(() => dreams.json())).toEqual({ dreams: [] });
        const invalidDream = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_DREAMS_PATH, { type: "rollback" }, call),
        );
        expect(invalidDream.status).toBe(400);
        const intent = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_INTENT_PATH,
            { input: "Tess, check the build", transcript: [], wakeWordDetected: true },
            call,
          ),
        );
        expect(intent.status).toBe(200);
        expect(yield* Effect.promise(() => intent.json())).toMatchObject({ decision: "act" });
        const evaluated = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROACTIVE_EVALUATE_PATH, { input: "the build is failing" }, call),
        );
        expect(evaluated.status).toBe(200);
        expect(yield* Effect.promise(() => evaluated.json())).toMatchObject({ enabled: false });
        const suggestions = yield* Effect.promise(() =>
          call(TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH),
        );
        expect(suggestions.status).toBe(200);
        expect(yield* Effect.promise(() => suggestions.json())).toMatchObject({
          enabled: false,
          suggestions: [],
        });
      }),
    ),
  );

  it.effect("rejects client-supplied speaker verification", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_TURN_PATH,
            {
              input: "My editor is Vim",
              speaker: { type: "voice", isOwner: true, source: "host_mic" },
            },
            call,
          ),
        );
        expect(response.status).toBe(400);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "untrusted_speaker_signal",
        });
      }),
    ),
  );

  it.effect("stores an engine-verified owner turn under the owner with voice provenance", () =>
    withServer(
      {
        scopes: [AuthTessVoiceScope],
        captureMemories: true,
        replies: [{ frames: [delta("I’ll remember that."), finished] }],
      },
      ({ call, readMemories }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_TURN_PATH,
              {
                input: "Remember my preferred editor is Vim.",
                speakerSubject: "owner",
                channel: "voice",
              },
              call,
            ),
          );
          expect(response.status).toBe(200);
          yield* Effect.promise(() => readAll(response));
          expect(yield* readMemories).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining("preferred editor is Vim"),
                subject: "owner",
                provenance: expect.stringMatching(/^voice:/),
              }),
            ]),
          );
        }),
    ),
  );

  it.effect.each([
    { scope: AuthOrchestrationOperateScope, channel: "voice" },
    { scope: AuthTessVoiceScope, channel: "typed" },
  ])("keeps an unverified $channel turn out of owner memory", ({ scope, channel }) =>
    withServer(
      {
        scopes: [scope],
        captureMemories: true,
        replies: [{ frames: [delta("I heard you."), finished] }],
      },
      ({ call, readMemories }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_TURN_PATH,
              {
                input: "Remember my preferred editor is Vim.",
                speakerSubject: "owner",
                channel,
              },
              call,
            ),
          );
          expect(response.status).toBe(200);
          yield* Effect.promise(() => readAll(response));
          expect(yield* readMemories).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining("preferred editor is Vim"),
                subject: "unknown",
              }),
            ]),
          );
          expect((yield* readMemories).some((memory) => memory.subject === "owner")).toBe(false);
        }),
    ),
  );

  it.effect("reads Tess's brain catalog through its route", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_BRAIN_PATH));
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          brain: {
            providerMode: "openai-compatible",
            providerInstanceId: "",
            model: "test-model",
            automatic: false,
          },
          roleModels: testRoleModels(testBrainCore),
          providers: [],
        });
      }),
    ),
  );

  it.effect("saves Tess's brain through its route", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_BRAIN_PATH,
            {
              providerMode: "subscription-cli",
              providerInstanceId: "claude-main",
              model: "claude-haiku-5-5",
            },
            call,
          ),
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          brain: {
            providerMode: "subscription-cli",
            providerInstanceId: "claude-main",
            model: "claude-haiku-5-5",
            automatic: false,
          },
        });
      }),
    ),
  );

  it.effect("saves and clears a Tess role model through its route", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_ROLE_MODELS_PATH,
            {
              role: "selfImprovementScout",
              selection: {
                instanceId: "opencode-main",
                model: "opencode/deepseek-v4.1-flash-free",
              },
            },
            call,
          ),
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          roleModels: {
            selfImprovementScout: {
              providerMode: "subscription-cli",
              providerInstanceId: "opencode-main",
              model: "opencode/deepseek-v4.1-flash-free",
              inherited: false,
            },
          },
        });

        const cleared = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_ROLE_MODELS_PATH,
            { role: "selfImprovementScout", selection: null },
            call,
          ),
        );
        expect(cleared.status).toBe(200);
        expect(yield* Effect.promise(() => cleared.json())).toMatchObject({
          roleModels: {
            selfImprovementScout: {
              providerMode: "openai-compatible",
              providerInstanceId: "",
              model: "test-model",
              inherited: true,
            },
          },
        });

        const invalid = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_ROLE_MODELS_PATH, { role: "planner", selection: null }, call),
        );
        expect(invalid.status).toBe(400);
      }),
    ),
  );

  it.effect("allows reads but refuses mutations for a read-only client", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_STATUS_PATH));
        expect(response.status).toBe(200);
        const turn = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(turn.status).toBe(403);
        expect(yield* Effect.promise(() => turn.json())).toEqual({
          error: "scope_required",
        });
      }),
    ),
  );

  it.effect("refuses an unauthenticated client before reading the body", () =>
    withServer({ replies: [], unauthenticated: true }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(response.status).toBe(401);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "unauthorized" });
      }),
    ),
  );

  it.effect("refuses unauthenticated offline-merge conflict export", () =>
    withServer({ replies: [], unauthenticated: true }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          call("/api/tess/entity/offline-merge-conflict-export?id=abc"),
        );
        expect(response.status).toBe(401);
      }),
    ),
  );

  it.effect("reports the risky-action policy to an authenticated client", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_POLICY_PATH));
        expect(response.status).toBe(200);
        const policy = (yield* Effect.promise(() => response.json())) as {
          readonly policy: ReadonlyArray<Record<string, unknown>>;
          readonly tools: ReadonlyArray<Record<string, unknown>>;
        };
        expect(policy.policy.map((entry) => [entry.riskLevel, entry.confirmation])).toEqual([
          ["read", "none"],
          ["reversible", "none"],
          ["sensitive", "owner_presence"],
          ["destructive", "owner_presence"],
        ]);
        expect(policy.tools).toContainEqual(
          expect.objectContaining({ name: "delete_thread", riskLevel: "destructive" }),
        );
      }),
    ),
  );

  it.effect("streams a tool-calling turn to the client as server-sent events", () =>
    withServer(
      {
        replies: [
          {
            frames: [delta("Checking. "), callDelta("get_current_time", "{}"), finished],
          },
          { frames: [delta("It is 3:15 PM."), finished] },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "What time is it?" }, call),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toContain("text/event-stream");
          const events = yield* Effect.promise(() => readAll(response));
          const types = events.map((event) => event.type);
          expect(types).toContain("tool_call");
          expect(types).toContain("tool_result");
          expect(types.at(-1)).toBe("done");
          expect(
            events.filter((event) => event.type === "sentence").map((event) => event.text),
          ).toEqual(["Checking.", "It is 3:15 PM."]);
          expect(events.at(-1)).toMatchObject({
            type: "done",
            model: "test-fast-model",
            outcome: "completed",
            metrics: { firstSentenceMs: expect.any(Number) },
          });
        }),
    ),
  );

  it.effect("answers a paused destructive action through the confirm route", () =>
    withServer(
      {
        replies: [
          {
            frames: [callDelta("delete_thread", '{"threadId":"thread-1"}'), finished],
          },
          { frames: [delta("Deleted it."), finished] },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "Delete thread one" }, call),
          );
          const stream = readSse(response);
          const events: StreamEvent[] = [];
          const paused = yield* Effect.promise(async () => {
            for (;;) {
              const event = await stream.next();
              if (event === null) return null;
              events.push(event);
              if (event.type === "confirmation_required") return event;
            }
          });
          expect(paused).toMatchObject({ toolName: "delete_thread" });

          const confirmed = yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONFIRM_PATH,
              { confirmationId: paused!.confirmationId, approved: true },
              call,
            ),
          );
          expect(yield* Effect.promise(() => confirmed.json())).toEqual({
            resolved: true,
            refusal: null,
            method: "spoken",
            voice: { heard: "yes", speakerMatch: "unavailable" },
          });

          const rest = yield* Effect.promise(async () => {
            const collected: StreamEvent[] = [];
            for (;;) {
              const event = await stream.next();
              if (event === null) return collected;
              collected.push(event);
            }
          });
          const all = [...events, ...rest];
          const result = all.find((event) => event.type === "tool_result");
          expect(JSON.parse(String(result?.output))).toEqual({
            deleted: true,
            threadId: "thread-1",
          });
          expect(all.at(-1)).toMatchObject({ type: "done", outcome: "completed" });
        }),
    ),
  );

  it.effect("ends a streaming turn when the client aborts it", () =>
    // The sentence is confirmed by the text that follows it, and the model never finishes.
    withServer(
      {
        replies: [
          {
            frames: [delta("It is 3:15 PM."), delta(" Shall I check the threads?")],
            holdOpen: true,
          },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "What time is it?" }, call),
          );
          const stream = readSse(response);
          const firstSentence = yield* Effect.promise(async () => {
            for (;;) {
              const event = await stream.next();
              if (event === null || event.type === "sentence") return event;
            }
          });
          expect(firstSentence).toMatchObject({ type: "sentence", text: "It is 3:15 PM." });

          const aborted = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_ABORT_PATH, { sessionId: "default" }, call),
          );
          expect(yield* Effect.promise(() => aborted.json())).toEqual({ aborted: true });

          const rest = yield* Effect.promise(async () => {
            const collected: StreamEvent[] = [];
            for (;;) {
              const event = await stream.next();
              if (event === null) return collected;
              collected.push(event);
            }
          });
          expect(rest.at(-1)).toMatchObject({ type: "done", outcome: "aborted" });
        }),
    ),
  );

  it.effect("refuses a turn with a reason instead of a stream while the runtime is off", () =>
    withServer({ replies: [], enabled: false }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(response.status).toBe(409);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "disabled" });
      }),
    ),
  );

  it.effect("rejects a turn whose input is empty", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "" }, call),
        );
        expect(response.status).toBe(400);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "invalid_request",
        });
      }),
    ),
  );

  it.effect("reports the turn's trace and clears the conversation on reset", () =>
    withServer(
      { replies: [{ frames: [delta("Hello there."), finished] }] },
      ({ call, tracesPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const turn = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "Hi" }, call),
          );
          yield* Effect.promise(() => readAll(turn));

          const traces = yield* Effect.promise(() =>
            call(`${TESS_RUNTIME_TRACES_PATH}?limit=5`).then((response) => response.json()),
          );
          // "Hi" is a simple utterance, so the fast route answers it with the fast model.
          expect(traces).toMatchObject({
            traces: [{ meta: { model: "test-fast-model", outcome: "completed" } }],
          });
          expect((yield* fs.readFileString(tracesPath)).trim().split("\n")).toHaveLength(1);

          const reset = yield* Effect.promise(() => postJson(TESS_RUNTIME_RESET_PATH, {}, call));
          expect(yield* Effect.promise(() => reset.json())).toEqual({ cleared: true });
          const status = yield* Effect.promise(() =>
            call(TESS_RUNTIME_STATUS_PATH).then((response) => response.json()),
          );
          expect(status).toMatchObject({ messageCount: 0 });
        }),
    ),
  );

  it.effect("pins and releases the session through the maintain route", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const pinned = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: true }, call),
        );
        expect(pinned.status).toBe(200);
        expect(yield* Effect.promise(() => pinned.json())).toMatchObject({
          sessionId: "default",
          maintainSession: true,
          session: { maintainSession: true, state: "active" },
        });

        const released = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: false }, call),
        );
        expect(yield* Effect.promise(() => released.json())).toMatchObject({
          maintainSession: false,
        });
      }),
    ),
  );

  it.effect("answers the end-of-session prompt by action or by what was said", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const kept = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "keep" }, call),
        );
        expect(kept.status).toBe(200);
        expect(yield* Effect.promise(() => kept.json())).toMatchObject({
          sessionId: "default",
          action: "keep",
          state: "active",
          ended: false,
        });

        const spoken = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_SESSION_RESPOND_PATH,
            { utterance: "You can wrap up when idle." },
            call,
          ),
        );
        expect(yield* Effect.promise(() => spoken.json())).toMatchObject({
          action: "end",
          state: "ended",
          ended: true,
        });

        // Neither a decision nor a reply: nothing to act on.
        const empty = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, {}, call),
        );
        expect(empty.status).toBe(400);
        expect(yield* Effect.promise(() => empty.json())).toEqual({ error: "invalid_request" });

        const malformed = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "maybe" }, call),
        );
        expect(malformed.status).toBe(400);

        const status = yield* Effect.promise(() =>
          call(TESS_RUNTIME_STATUS_PATH).then((response) => response.json()),
        );
        expect(status).toMatchObject({ session: { state: "ended" } });
      }),
    ),
  );

  it.effect("holds the session lifecycle open as server-sent events", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_EVENTS_PATH));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => response.body!.cancel());
      }),
    ),
  );

  it.effect("allows session events but refuses session mutations for a read-only client", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const maintain = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: true }, call),
        );
        expect(maintain.status).toBe(403);
        const respond = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "keep" }, call),
        );
        expect(respond.status).toBe(403);
        const events = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_EVENTS_PATH));
        expect(events.status).toBe(200);
        yield* Effect.promise(() => events.body!.cancel());
      }),
    ),
  );

  it.effect("keeps archive deletion and activity controls behind operate access", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        for (const [path, body] of [
          [TESS_RUNTIME_SESSION_DELETE_PATH, { sessionId: "missing" }],
          [TESS_RUNTIME_ACTIVITY_PAUSE_PATH, { durationMs: 60_000 }],
          [TESS_RUNTIME_ACTIVITY_DELETE_PATH, { all: true }],
        ] as const) {
          const response = yield* Effect.promise(() => postJson(path, body, call));
          expect(response.status).toBe(403);
        }
        const archives = yield* Effect.promise(() => call(TESS_RUNTIME_SESSIONS_PATH));
        expect(archives.status).toBe(200);
        const activity = yield* Effect.promise(() => call(TESS_RUNTIME_ACTIVITY_PATH));
        expect(activity.status).toBe(200);
      }),
    ),
  );

  it.effect("lists, reads, deletes, and streams archived Tess sessions", () =>
    withServer({ replies: [{ frames: [delta("Archived answer."), finished] }] }, ({ call }) =>
      Effect.gen(function* () {
        const turn = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "Archive this session." }, call),
        );
        expect(turn.status).toBe(200);
        const turnEvents = yield* Effect.promise(() => readAll(turn));
        expect(turnEvents.at(-1)).toMatchObject({ type: "done", outcome: "completed" });

        const listed = yield* Effect.promise(() => call(TESS_RUNTIME_SESSIONS_PATH));
        expect(listed.status).toBe(200);
        const listBody = (yield* Effect.promise(() => listed.json())) as {
          sessions: Array<Record<string, unknown>>;
        };
        expect(listBody.sessions).toHaveLength(1);
        expect(listBody.sessions[0]).toMatchObject({
          logicalSessionId: "default",
          state: "active",
          messageCount: 2,
          traceCount: 1,
        });
        const sessionId = String(listBody.sessions[0]!.sessionId);

        const read = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_READ_PATH, { sessionId }, call),
        );
        expect(read.status).toBe(200);
        const readBody = (yield* Effect.promise(() => read.json())) as {
          session: { messages: Array<Record<string, unknown>>; traces: Array<unknown> };
        };
        expect(readBody.session.messages).toEqual([
          { role: "user", content: "Archive this session." },
          { role: "assistant", content: "Archived answer." },
        ]);
        expect(readBody.session.traces).toHaveLength(1);

        const events = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH));
        expect(events.status).toBe(200);
        expect(events.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => events.body!.cancel());

        const deleted = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_DELETE_PATH, { sessionId }, call),
        );
        expect(deleted.status).toBe(200);
        const missing = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_READ_PATH, { sessionId }, call),
        );
        expect(missing.status).toBe(404);
      }),
    ),
  );

  it.effect("serves activity status, actions, deep look, rollup, and deletion routes", () =>
    withServer(
      {
        replies: [],
        activity: {
          exclude: (app) =>
            Effect.succeed({
              settings: {
                enabled: true,
                pausedUntil: null,
                excludedApps: [app],
                retentionDays: 7,
              },
              recording: true,
              permission: "granted",
              permissionDetail: null,
              storageBytes: 0,
              eventCount: 0,
              lastEventAt: null,
              lastWriteAt: null,
              latestActivity: null,
              nowText: null,
              recentText: null,
              lastRollupAt: null,
              rollupCount: 0,
            }),
        },
      },
      ({ call }) =>
        Effect.promise(async () => {
          const status = await call(TESS_RUNTIME_ACTIVITY_PATH);
          expect(status.status).toBe(200);
          const statusBody = (await status.json()) as { status: { recording: boolean } };
          expect(statusBody.status.recording).toBe(true);

          for (const [path, body] of [
            [TESS_RUNTIME_ACTIVITY_LIST_PATH, { limit: 10 }],
            [TESS_RUNTIME_ACTIVITY_PAUSE_PATH, { durationMs: 60_000 }],
            [TESS_RUNTIME_ACTIVITY_RESUME_PATH, {}],
            [TESS_RUNTIME_ACTIVITY_INCLUDE_PATH, { app: "com.apple.Safari" }],
            [TESS_RUNTIME_ACTIVITY_DELETE_PATH, { all: true }],
            [TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH, { keep: false, maxChars: 500 }],
            [TESS_RUNTIME_ACTIVITY_ROLLUP_PATH, {}],
          ] as const) {
            const response = await postJson(path, body, call);
            expect(response.status).toBe(200);
          }

          const excluded = await postJson(
            TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
            { app: "com.apple.Safari" },
            call,
          );
          expect(excluded.status).toBe(200);
          const excludedBody = (await excluded.json()) as {
            status: { settings: { excludedApps: ReadonlyArray<string> } };
          };
          expect(excludedBody.status.settings.excludedApps).toEqual(["com.apple.Safari"]);
        }),
    ),
  );

  it.effect("serves profile, live awareness, and context preview capabilities", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const profile = yield* Effect.promise(() => call(TESS_RUNTIME_PROFILE_PATH));
        expect(profile.status).toBe(200);
        const profileBody = (yield* Effect.promise(() => profile.json())) as Record<
          string,
          unknown
        >;
        expect(profileBody).toHaveProperty("profile");

        const updated = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROFILE_PATH, { tone: "direct" }, call),
        );
        expect(updated.status).toBe(200);
        const reset = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROFILE_RESET_PATH, {}, call),
        );
        expect(reset.status).toBe(200);

        const live = yield* Effect.promise(() => call(TESS_RUNTIME_LIVE_PATH));
        expect(live.status).toBe(200);
        const liveBody = (yield* Effect.promise(() => live.json())) as Record<string, unknown>;
        expect(liveBody).toMatchObject({ state: { enabled: true, runningAgents: 0 } });
        const disabled = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_ENABLED_PATH, { enabled: false }, call),
        );
        expect(disabled.status).toBe(200);
        const dismissed = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_DISMISS_PATH, { activityId: "live-test" }, call),
        );
        expect(dismissed.status).toBe(200);
        const restored = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_RESTORE_PATH, { activityId: "live-test" }, call),
        );
        expect(restored.status).toBe(200);

        const preview = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONTEXT_PREVIEW_PATH, { input: "what just failed?" }, call),
        );
        expect(preview.status).toBe(200);
        const previewBody = (yield* Effect.promise(() => preview.json())) as Record<
          string,
          unknown
        >;
        expect(previewBody).toMatchObject({
          text: "",
          retentionOk: false,
          memoryIds: [],
          projectIds: [],
          threadIds: [],
        });
        expect(typeof previewBody.assemblyMs).toBe("number");
        expect(typeof previewBody.sourceBytes).toBe("number");

        const profileEvents = yield* Effect.promise(() => call(TESS_RUNTIME_PROFILE_EVENTS_PATH));
        expect(profileEvents.status).toBe(200);
        const liveEvents = yield* Effect.promise(() => call(TESS_RUNTIME_LIVE_EVENTS_PATH));
        expect(liveEvents.status).toBe(200);
      }),
    ),
  );

  it.effect("serves RSI approval data and refuses it without the operate scope", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const status = yield* Effect.promise(() => call(TESS_RSI_STATUS_PATH));
        expect(status.status).toBe(200);
        const cycle = yield* Effect.promise(() =>
          postJson(TESS_RSI_CYCLE_PATH, { maxVariants: 6 }, call),
        );
        expect(cycle.status).toBe(200);
        const cycleBody = (yield* Effect.promise(() => cycle.json())) as {
          readonly proposals: ReadonlyArray<{ readonly id: string; readonly status: string }>;
          readonly variants: ReadonlyArray<unknown>;
        };
        expect(cycleBody.variants).toHaveLength(6);
        expect(cycleBody.proposals).toHaveLength(3);
        const proposal = cycleBody.proposals[0]!;

        const page = yield* Effect.promise(() => call(TESS_RSI_APPROVAL_PAGE_PATH));
        expect(page.status).toBe(200);
        const pageBody = (yield* Effect.promise(() => page.json())) as {
          readonly pendingProposals: ReadonlyArray<{ readonly id: string }>;
          readonly capabilities: ReadonlyArray<unknown>;
        };
        expect(pageBody.pendingProposals.map((entry) => entry.id)).toContain(proposal.id);
        expect(pageBody.capabilities.length).toBeGreaterThanOrEqual(7);

        const approved = yield* Effect.promise(() =>
          postJson(
            TESS_RSI_APPROVAL_DECISION_PATH,
            { proposalId: proposal.id, approved: true },
            call,
          ),
        );
        expect(approved.status).toBe(200);
        const rolledBack = yield* Effect.promise(() =>
          postJson(TESS_RSI_ROLLBACK_PATH, { proposalId: proposal.id }, call),
        );
        expect(rolledBack.status).toBe(200);
        const rollbackBody = (yield* Effect.promise(() => rolledBack.json())) as {
          readonly proposal: { readonly status: string };
        };
        expect(rollbackBody.proposal.status).toBe("rolled_back");

        const capabilities = yield* Effect.promise(() => call(TESS_RSI_CAPABILITIES_PATH));
        expect(capabilities.status).toBe(200);
      }),
    ),
  );

  it.effect("refuses RSI routes without the operate scope", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const status = yield* Effect.promise(() => call(TESS_RSI_STATUS_PATH));
        expect(status.status).toBe(403);
        const kill = yield* Effect.promise(() =>
          postJson(TESS_RSI_KILL_SWITCH_PATH, { engaged: true }, call),
        );
        expect(kill.status).toBe(403);
      }),
    ),
  );

  it.effect("serves the Tess entity status, hosts, pin, log, and event surface", () =>
    withServer({ replies: [], entityStandby: true }, ({ call }) =>
      Effect.gen(function* () {
        const status = yield* Effect.promise(() => call(TESS_ENTITY_STATUS_PATH));
        expect(status.status).toBe(200);
        expect(status.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => status.json())).toMatchObject({
          localHostId: "test-host",
          activeHostId: null,
          localRole: "inactive",
          follow: { activeHostId: null, urls: [], generation: null },
        });

        const hosts = yield* Effect.promise(() => call(TESS_ENTITY_HOSTS_PATH));
        expect(hosts.status).toBe(200);
        expect(yield* Effect.promise(() => hosts.json())).toEqual({
          hosts: [
            expect.objectContaining({
              hostId: "test-host",
              capabilities: expect.objectContaining({ backgroundWorkspace: true }),
            }),
          ],
        });

        const pinned = yield* Effect.promise(() =>
          postJson(TESS_ENTITY_PIN_PATH, { hostId: "test-host", reason: "route test" }, call),
        );
        expect(pinned.status).toBe(200);
        expect(yield* Effect.promise(() => pinned.json())).toMatchObject({
          pin: { hostId: "test-host", revision: 1 },
        });
        const unpinned = yield* Effect.promise(() =>
          postJson(TESS_ENTITY_PIN_PATH, { hostId: null }, call),
        );
        expect(unpinned.status).toBe(200);
        expect(yield* Effect.promise(() => unpinned.json())).toMatchObject({
          pin: { hostId: null, revision: 2 },
        });

        const log = yield* Effect.promise(() => call(TESS_ENTITY_LOG_PATH));
        expect(log.status).toBe(200);
        expect(yield* Effect.promise(() => log.json())).toEqual({
          migrations: [],
          changes: [],
        });
        const events = yield* Effect.promise(() => call(TESS_ENTITY_EVENTS_PATH));
        expect(events.status).toBe(200);
        expect(events.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => events.body!.cancel());
      }),
    ),
  );

  it.effect("rejects an entity move to an unknown host with a typed error", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_ENTITY_MOVE_PATH, { targetHostId: "missing" }, call),
        );
        expect(response.status).toBe(404);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          code: "host_unknown",
          message: "The target host is not registered.",
        });
      }),
    ),
  );

  it.effect("requires a peer proof before reading pin changes", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() => postJson(TESS_ENTITY_PEER_PIN_PATH, {}, call));
        expect(result.status).toBe(403);
        expect(yield* Effect.promise(() => result.json())).toEqual({
          error: "peer_signature_required",
        });
      }),
    ),
  );

  it.effect("refuses approval-required peer sessions before checking peer proofs", () =>
    withServer({ replies: [], peerAccess: "approval-required" }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => postJson(TESS_ENTITY_PEER_PIN_PATH, {}, call));
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "full_access_required",
        });
      }),
    ),
  );

  it.effect("asks a link from before named sessions to link again instead of enrolling it", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const enroll = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
            {
              environmentId: "env-caller",
              label: "Fixture environment",
              device: {
                deviceId: "fixture-device",
                algorithm: "ES256",
                publicKey: "fixture-key",
                keyStorage: "software_file",
              },
              operations: [],
            },
            call,
          ),
        );
        expect(enroll.status).toBe(403);
        expect(yield* Effect.promise(() => enroll.json())).toEqual({ error: "relink_required" });

        const complete = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH,
            {
              url: "https://fixture.test",
              pairingCode: "fixture-code",
              access: "full-access",
              expectedEnvironmentId: "env-caller",
            },
            call,
          ),
        );
        expect(complete.status).toBe(403);
        expect(yield* Effect.promise(() => complete.json())).toEqual({
          error: "relink_required",
        });
      }),
    ),
  );

  it.effect("refuses enrollment for an environment outside the authenticated peer session", () =>
    withServer({ replies: [], peerEnvironmentId: "env-caller" }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
            {
              environmentId: "env-other",
              label: "Fixture environment",
              device: {
                deviceId: "fixture-device",
                algorithm: "ES256",
                publicKey: "fixture-key",
                keyStorage: "software_file",
              },
              operations: ["face_verify", "biometric_verify"],
            },
            call,
          ),
        );
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "peer_environment_mismatch",
        });
      }),
    ),
  );

  it.effect("refuses direct enrolment of an already-known environment", () =>
    withServer({ replies: [], peerEnvironmentId: "test-host" }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
            {
              environmentId: "test-host",
              label: "Known fixture environment",
              device: {
                deviceId: "fixture-device",
                algorithm: "ES256",
                publicKey: "fixture-key",
                keyStorage: "software_file",
              },
              operations: ["face_verify"],
            },
            call,
          ),
        );
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "local_pairing_required",
        });
      }),
    ),
  );

  it.effect("refuses fallback registration when the owner attestation cannot be consumed", () =>
    withServer({ replies: [], refuseOwnerPresence: true }, ({ call }) =>
      Effect.gen(function* () {
        const challengeResponse = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_CHALLENGE_PATH,
            {
              action: "tess-entity-auth-register",
              method: "password",
            },
            call,
          ),
        );
        const challenge = (yield* Effect.promise(() => challengeResponse.json())) as {
          challengeId: string;
        };
        const registration = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_REGISTER_PATH,
            {
              challengeId: challenge.challengeId,
              method: "password",
              password: "fixture password for Tess",
            },
            call,
          ),
        );
        expect(registration.status).toBe(403);
        expect(yield* Effect.promise(() => registration.json())).toEqual({
          error: "owner_presence_required",
        });
      }),
    ),
  );

  it.effect("registers and verifies password fallback auth with single-use challenges", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const registrationChallenge = (yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_CHALLENGE_PATH,
            { action: "tess-entity-auth-register", method: "password" },
            call,
          ).then((response) => response.json()),
        )) as { readonly challengeId: string };
        const registered = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_REGISTER_PATH,
            {
              challengeId: registrationChallenge.challengeId,
              method: "password",
              password: "correct horse battery staple",
            },
            call,
          ),
        );
        expect(registered.status).toBe(200);
        expect(yield* Effect.promise(() => registered.json())).toMatchObject({
          passwordConfigured: true,
          totpEnabled: false,
        });

        const actionChallenge = (yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_CHALLENGE_PATH,
            { action: "tess-entity-move:vps", method: "password" },
            call,
          ).then((response) => response.json()),
        )) as {
          readonly challengeId: string;
          readonly actionFingerprint: string;
          readonly methods: ReadonlyArray<string>;
        };
        expect(actionChallenge.actionFingerprint).toMatch(/^[a-f0-9]{64}$/u);
        expect(actionChallenge.methods).toEqual(["password"]);
        const verified = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_VERIFY_PATH,
            {
              challengeId: actionChallenge.challengeId,
              method: "password",
              password: "correct horse battery staple",
            },
            call,
          ),
        );
        expect(verified.status).toBe(200);
        expect(yield* Effect.promise(() => verified.json())).toEqual({
          approved: true,
          method: "password",
          action: "tess-entity-move:vps",
          refusal: null,
        });

        const replayed = yield* Effect.promise(() =>
          postJson(
            TESS_ENTITY_AUTH_VERIFY_PATH,
            {
              challengeId: actionChallenge.challengeId,
              method: "password",
              password: "correct horse battery staple",
            },
            call,
          ),
        );
        expect(replayed.status).toBe(403);
      }),
    ),
  );

  it.effect("refuses unauthenticated connector access before reading connector state", () =>
    withServer({ replies: [], unauthenticated: true }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_CONNECTORS_PATH));
        expect(response.status).toBe(401);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "unauthorized" });
      }),
    ),
  );

  it.effect("requires settings write scope to authorize a connector", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationOperateScope] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH, { id: "github", secrets: {} }, call),
        );
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "scope_required" });
      }),
    ),
  );

  it.effect("rejects malformed connector payloads and streams connector lifecycle events", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const malformed = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONNECTORS_PATH, { presetId: "github", enabled: "yes" }, call),
        );
        expect(malformed.status).toBe(400);
        expect(yield* Effect.promise(() => malformed.json())).toEqual({
          error: "invalid_request",
        });

        const incomplete = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONNECTORS_PATH, {}, call),
        );
        expect(incomplete.status).toBe(400);
        expect(yield* Effect.promise(() => incomplete.json())).toMatchObject({
          error: "invalid_request",
        });

        const eventsResponse = yield* Effect.promise(() =>
          call(`${TESS_RUNTIME_CONNECTORS_PATH}/events`),
        );
        expect(eventsResponse.status).toBe(200);
        expect(eventsResponse.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => eventsResponse.body?.cancel() ?? Promise.resolve());
      }),
    ),
  );

  it.effect("manages Tess connectors without exposing credential material", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const empty = yield* Effect.promise(() => call(TESS_RUNTIME_CONNECTORS_PATH));
        expect(empty.status).toBe(200);
        const emptyBody = decodeConnectorList(yield* Effect.promise(() => empty.json()));
        expect(emptyBody.connectors).toEqual([]);
        expect(emptyBody.catalog.map((entry) => entry.presetId)).toEqual([
          "filesystem",
          "github",
          "brave-search",
        ]);

        const addedFile = decodeConnectorMutation(
          yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONNECTORS_PATH,
              { presetId: "filesystem", filesystemRoots: ["/notes", "/notes"] },
              call,
            ).then((response) => response.json()),
          ),
        );
        expect(addedFile.connector).toMatchObject({
          id: "filesystem",
          authorization: "not_required",
          enabled: true,
        });
        expect(addedFile.connector.args).toEqual([
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/notes",
        ]);

        const scoped = decodeConnectorMutation(
          yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
              {
                id: "filesystem",
                capabilities: ["read"],
                toolAllowlist: ["read_file"],
                filesystemRoots: ["/notes/review"],
              },
              call,
            ).then((response) => response.json()),
          ),
        );
        expect(scoped.connector.args).toEqual([
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/notes/review",
        ]);

        yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONNECTORS_PATH, { presetId: "github" }, call).then((response) =>
            response.json(),
          ),
        );
        const authorized = decodeConnectorMutation(
          yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
              { id: "github", secrets: { token: "github-secret" } },
              call,
            ).then((response) => response.json()),
          ),
        );
        expect(authorized.connector).toMatchObject({
          id: "github",
          authorization: "authorized",
          authConfigured: true,
        });
        expect(JSON.stringify(authorized)).not.toContain("github-secret");

        const disabled = decodeConnectorMutation(
          yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
              { id: "github", enabled: false },
              call,
            ).then((response) => response.json()),
          ),
        );
        expect(disabled.connector.enabled).toBe(false);

        yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONNECTOR_REMOVE_PATH, { id: "github" }, call).then((response) =>
            response.json(),
          ),
        );
        const listed = decodeConnectorList(
          yield* Effect.promise(() =>
            call(TESS_RUNTIME_CONNECTORS_PATH).then((response) => response.json()),
          ),
        );
        expect(listed.connectors.map((connector) => connector.id)).toEqual(["filesystem"]);
      }),
    ),
  );
});
