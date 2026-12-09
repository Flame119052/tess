import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off - real HTTP streaming boundary test.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import {
  AuthSessionId,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTessVoiceScope,
  type AuthEnvironmentScope,
  CloudSpeechError,
  SpeechSynthesisError,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  SPEECH_MAX_OPTIONS_BYTES,
<<<<<<< HEAD
  TextGenerationError,
=======
  SPEECH_SYNTHESIS_MAX_TEXT,
>>>>>>> 3f3643b93ee62e1eb509270f9c280890fb3fca96
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type EnvironmentSpeechModel,
  EnvironmentVoiceHttpApi,
  ENVIRONMENT_TTS_STREAM_PATH,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as NetAddress from "effect/net/NetAddress";
import * as SpeechService from "./SpeechService.ts";
import * as TessVoiceSidecar from "./TessVoiceSidecar.ts";
import * as TtsService from "./TtsService.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";
import * as VoiceModulesService from "./VoiceModulesService.ts";
import * as VoiceProfileService from "./VoiceProfileService.ts";
import * as WakeWordService from "./WakeWordService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { speechHttpApiLayer } from "./http.ts";
<<<<<<< HEAD
import { TessActiveHostProxy } from "../tess/activeHostProxy.ts";
=======
import * as MathSpeech from "./MathSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
>>>>>>> 3f3643b93ee62e1eb509270f9c280890fb3fca96

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);

const principalWith = (scopes: ReadonlySet<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes,
      }),
    ),
  );
const principal = (...scopes: AuthEnvironmentScope[]) => principalWith(new Set(scopes));

const engineStatus = {
  enabled: true,
  source: "override" as const,
  processes: [],
  budgetBytes: 1024,
  sidecarRssBytes: 0,
  overBudget: false,
  overrideAllowed: true,
};

const dependencies = Layer.mergeAll(
  Layer.mock(TessVoiceSidecar.TessVoiceSidecar)({
    status: Effect.succeed(engineStatus),
    restart: Effect.succeed(engineStatus),
    getEraseUrl: () => null,
  }),
  Layer.mock(TessActiveHostProxy)({
    postIfInactive: () => Effect.succeed(null),
  }),
  Layer.mock(CloudSpeech.CloudSpeech)({}),
  Layer.mock(SpeechSynthesisStreams.SpeechSynthesisStreams)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
  }),
  VoiceMemoryCoordinator.layer,
  Layer.mock(VoiceModulesService.VoiceModulesService)({}),
  Layer.mock(VoiceProfileService.VoiceProfileService)({}),
  Layer.mock(WakeWordService.WakeWordService)({}),
  Layer.mock(TtsService.TtsService)({
    status: Effect.succeed({ supported: false as const, reason: "test" }),
    models: Effect.succeed({ models: [] }),
    downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
    selectModel: () => Effect.succeed({ models: [] }),
    cancelDownload: () => Effect.succeed({ models: [] }),
    removeModel: () => Effect.succeed({ models: [] }),
    updateSettings: () => Effect.succeed({ supported: false as const, reason: "test" }),
    synthesize: () => Effect.succeed(new Uint8Array(0)),
    stream: () => Effect.succeed(Stream.empty),
    unload: Effect.void,
  }),
  Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("not used"),
      generatePrContent: () => Effect.die("not used"),
      generateBranchName: () => Effect.die("not used"),
      generateThreadTitle: () => Effect.die("not used"),
      generateReviewGuide: () => Effect.die("not used"),
      generateTranscriptionPostProcessing: () => Effect.die("not used"),
    }),
  ),
);

effectIt.effect.each([false, true])(
  "guards speech generation and model discovery with operate scope (%s)",
  (allowed) =>
    Effect.gen(function* () {
      const start = vi.fn<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]["start"]>(() =>
        Effect.succeed("stream-token"),
      );
      const synthesisModels = vi.fn(() => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG));
      const local = {
        download: vi.fn(() => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG)),
        wordTiming: Effect.succeed({ state: "downloadable" as const, size: 205 }),
      };
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(Layer.mock(OpenRouterSignIn.OpenRouterSignIn)({})),
          Layer.provide(Layer.mock(MathSpeech.MathSpeech)({})),
          Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
          Layer.provide(Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)(local)),
          Layer.provide(
            principal(allowed ? AuthOrchestrationOperateScope : AuthSettingsWriteScope),
          ),
          Layer.provide(Layer.mock(CloudSpeech.CloudSpeech)({ synthesisModels })),
          Layer.provide(Layer.mock(SpeechSynthesisStreams.SpeechSynthesisStreams)({ start })),
          Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const payload = {
        text: "Hello.",
        model: "speech",
        voice: "reader",
        speed: 1,
        language: "auto",
      };
      const call = (text: string, provider = "xai") =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost/api/voice/synthesis/${provider}/stream`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...payload, text }),
            }),
            context,
          ),
        );
      const response = yield* call(payload.text);
      const catalog = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/xai/models"), context),
      );
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(catalog.status).toBe(allowed ? 200 : 403);
      // A provider without word timings offers the model that times them.
      if (allowed)
        expect(
          (yield* Effect.promise(() => catalog.json() as Promise<SpeechSynthesisCatalog>))
            .wordTimingModel,
        ).toEqual({
          state: "downloadable",
          size: 205,
        });
      // Installing a local model downloads hundreds of megabytes, so it needs settings access.
      const install = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: "supertonic-3" }),
          }),
          context,
        ),
      );
      expect(install.status).toBe(allowed ? 403 : 200);
      expect(local.download).toHaveBeenCalledTimes(allowed ? 0 : 1);
      expect((yield* call(payload.text, "local")).status).toBe(allowed ? 200 : 403);
      expect(start).toHaveBeenCalledTimes(allowed ? 2 : 0);
      if (allowed) {
        expect(yield* Effect.promise(() => response.json())).toEqual({ token: "stream-token" });
        expect(start).toHaveBeenCalledWith("xai", payload);
        expect(start).toHaveBeenCalledWith("local", payload);
        expect((yield* call("a".repeat(SPEECH_SYNTHESIS_MAX_TEXT + 1))).status).toBe(400);
        expect(start).toHaveBeenCalledTimes(2);
        start.mockReturnValueOnce(
          Effect.fail(
            new SpeechSynthesisError({
              provider: "xai",
              reason: "unavailable",
              cause: new Error("private provider diagnostic"),
            }),
          ),
        );
        const failure = yield* call(payload.text);
        expect(failure.status).toBe(422);
        const body = yield* Effect.promise(() => failure.json());
        expect(body).toMatchObject({ provider: "xai", reason: "unavailable" });
        expect(body).not.toHaveProperty("cause");
        expect(JSON.stringify(body)).not.toContain("private provider diagnostic");
      } else {
        expect(synthesisModels).not.toHaveBeenCalled();
      }
    }).pipe(Effect.scoped),
);

effectIt.live("rejects oversized chunked audio without invoking transcription", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn(() => Effect.succeed("unexpected"));
    const routes = HttpApiBuilder.layer(
      HttpApi.make("environment").add(EnvironmentVoiceHttpApi),
    ).pipe(
      Layer.provide(speechHttpApiLayer),
      Layer.provide(Layer.mock(OpenRouterSignIn.OpenRouterSignIn)({})),
      Layer.provide(Layer.mock(MathSpeech.MathSpeech)({})),
      Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
      Layer.provide(Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({})),
      Layer.provide(principal(AuthOrchestrationOperateScope)),
      Layer.provide(
        Layer.succeed(SpeechService.SpeechService, {
          status: Effect.succeed({ supported: false as const, reason: "test" }),
          prepareModel: Effect.void,
          unloadModel: () => Effect.void,
          models: () => Effect.succeed({ models: [] }),
          downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
          linkModels: () => Effect.succeed({ models: [] }),
          selectModel: () => Effect.succeed({ models: [] }),
          selectPersonalModel: () => Effect.succeed({ supported: false as const, reason: "test" }),
          cancelDownload: () => Effect.succeed({ models: [] }),
          updateAcceleration: () => Effect.succeed({ supported: false as const, reason: "test" }),
          updateModelUnloadTimeout: () =>
            Effect.succeed({ supported: false as const, reason: "test" }),
          transcribe,
          startStream: () => Effect.die("not used"),
          removeModel: () => Effect.succeed({ models: [] }),
          detectSpeech: () =>
            Effect.succeed({
              hasSpeech: false,
              maxProbability: 0,
              speechFrames: 0,
              totalFrames: 0,
            }),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `http://${host}:${address.port}/api/voice/transcribe`;
      const select = yield* Effect.promise(() =>
        fetch(new URL("models/select", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: "test" }),
        }),
      );
      expect(select.status).toBe(403);
      const changeKey = yield* Effect.promise(() =>
        fetch(new URL("cloud/xai/key", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "fixture" }),
        }),
      );
      expect(changeKey.status).toBe(403);
      yield* Effect.promise(() =>
        expect(
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new Uint8Array(SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 4),
                );
                controller.enqueue(new Uint8Array(4));
                controller.close();
              },
            }),
            duplex: "half",
          }),
        ).resolves.toMatchObject({ status: 413 }),
      );
      expect(transcribe).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, dependencies)));
  }),
);

effectIt.effect(
  "keeps keys write-only and returns provider failures without an auth challenge",
  () =>
    Effect.gen(function* () {
      let stored = false;
      const reference = { provider: "work", reference: "op://Work/Voice/key" };
      const scopes = new Set<AuthEnvironmentScope>([
        AuthOrchestrationOperateScope,
        AuthSettingsWriteScope,
      ]);
      const save = vi.fn();
      const transcribe = vi.fn();
      const cloud = Layer.mock(CloudSpeech.CloudSpeech)({
        configured: Effect.sync(() => ({ openai: stored, xai: false })),
        models: Effect.succeed([{ id: "acme/transcribe-1", name: "Acme Transcribe" }]),
        setKey: (provider, key) =>
          Effect.sync(() => {
            save(provider, key);
            stored =
              provider === "openai" &&
              Redacted.isRedacted(key) &&
              Redacted.value(key) === "fixture";
          }),
        transcribe: (provider, _pcm, _options, model) => {
          transcribe(provider, model);
          return Effect.fail(
            new CloudSpeechError({
              provider,
              reason: "rejected-key",
              cause: new Error("Provider diagnostic containing a fixture credential"),
            }),
          );
        },
      });
      const linkSynthesis = vi.fn();
      const local = Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({
        catalog: Effect.succeed({
          ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
          models: [
            {
              id: "fixture-voice",
              name: "Fixture voice",
              voices: [],
              install: {
                state: "installed",
                size: 1,
                linkedFrom: "/home/someone/models/voice.gguf",
              },
            },
          ],
        }),
        link: (source) => {
          linkSynthesis(source);
          return Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG);
        },
      });
      const linkedModel: EnvironmentSpeechModel = {
        id: "fixture/model",
        name: "Fixture",
        description: "",
        size: 1,
        languages: ["en"],
        accuracy: 0,
        speed: 0,
        recommended: false,
        supportsStreaming: false,
        supportsLanguageDetection: false,
        supportsTranslation: false,
        active: true,
        state: "installed",
        linkedFrom: "/home/someone/models/fixture.gguf",
      };
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(Layer.mock(OpenRouterSignIn.OpenRouterSignIn)({})),
          Layer.provide(Layer.mock(MathSpeech.MathSpeech)({})),
          Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
          Layer.provide(local),
          Layer.provide(principalWith(scopes)),
          Layer.provide(
            Layer.mock(SpeechService.SpeechService)({
              models: () => Effect.succeed({ models: [linkedModel] }),
              downloadModel: () => Effect.succeed({ models: [linkedModel], cancelled: true }),
              selectPersonalModel: () =>
                Effect.succeed({ supported: false as const, reason: "test" }),
              detectSpeech: () =>
                Effect.succeed({
                  hasSpeech: false,
                  maxProbability: 0,
                  speechFrames: 0,
                  totalFrames: 0,
                }),
            }),
          ),
          Layer.provide(cloud),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const call = (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/api/voice/cloud/${path}`, init), context),
        );
      const saved = yield* call("openai/key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "fixture" }),
      });
      expect(saved.status).toBe(204);
      expect(yield* Effect.promise(() => saved.text())).toBe("");
      const keys = yield* call("keys");
      expect(yield* Effect.promise(() => keys.json())).toEqual({
        openai: true,
        xai: false,
      });
      const setReference = (key: unknown) =>
        call("xai/key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
      // A reference needs the scope that saving it through settings would.
      const refused = yield* setReference(reference);
      expect(refused.status).toBe(403);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
      expect(save).toHaveBeenCalledTimes(1);
      scopes.add(AuthProvidersManageScope);
      expect((yield* setReference(reference)).status).toBe(204);
      expect(save).toHaveBeenLastCalledWith("xai", reference);
      expect((yield* setReference(reference.reference)).status).toBe(400);
      expect(save).toHaveBeenCalledTimes(2);
      const failed = yield* call("openai/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(failed.status).toBe(422);
      expect(yield* Effect.promise(() => failed.json())).toEqual({
        _tag: "CloudSpeechError",
        provider: "openai",
        reason: "rejected-key",
      });
      expect(transcribe).toHaveBeenLastCalledWith("openai", undefined);
      const catalog = yield* call("openrouter/models");
      expect(yield* Effect.promise(() => catalog.json())).toEqual({
        models: [{ id: "acme/transcribe-1", name: "Acme Transcribe" }],
      });
      const audio = {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      };
      expect((yield* call("openrouter/transcribe?model=openrouter%2Fauto", audio)).status).toBe(
        400,
      );
      expect((yield* call("openrouter/transcribe?model=acme%2Ftranscribe-1", audio)).status).toBe(
        422,
      );
      expect(transcribe).toHaveBeenLastCalledWith("openrouter", "acme/transcribe-1");
      // Naming a path on the environment needs filesystem access, not only settings access.
      const linkSynthesisModel = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/link", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "/models" }),
          }),
          context,
        ),
      );
      expect(linkSynthesisModel.status).toBe(403);
      expect(linkSynthesis).not.toHaveBeenCalled();
      const synthesisModels = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/local/models"), context),
      );
      expect(yield* Effect.promise(() => synthesisModels.text())).not.toContain("/home/someone");
      const link = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/link", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "/models" }),
          }),
          context,
        ),
      );
      expect(link.status).toBe(403);
      const listed = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/models"), context),
      );
      expect(yield* Effect.promise(() => listed.text())).not.toContain("/home/someone");
      const downloaded = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: linkedModel.id }),
          }),
          context,
        ),
      );
      expect(downloaded.status).toBe(200);
      const { linkedFrom: _, ...publicModel } = linkedModel;
      expect(yield* Effect.promise(() => downloaded.json())).toEqual({
        models: [publicModel],
        cancelled: true,
      });
    }),
);

effectIt.effect.each([
  {
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechUnsupportedPlatformError({
      platform: "win32",
      architecture: "arm64",
    }),
    reason: "speech_unavailable",
  },
  {
    malformedOptions: true,
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    oversized: true,
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechBusyError({ operation: "transcription" }),
    reason: "speech_busy",
  },
])(
  "returns a typed client error for $reason instead of HTTP 500",
  ({ error, reason, ...options }) =>
    Effect.gen(function* () {
      // Only authentication and the native service are replaced; exercise the actual HTTP handlers and codecs.
      const transcribe = vi.fn(() => Effect.fail(error));
      const service = Layer.succeed(SpeechService.SpeechService, {
        status: Effect.succeed({ supported: false as const, reason: "test" }),
        prepareModel: Effect.void,
        unloadModel: () => Effect.void,
        models: () => Effect.succeed({ models: [] }),
        downloadModel: () => Effect.fail(error),
        linkModels: () => Effect.fail(error),
        selectModel: () => Effect.fail(error),
        selectPersonalModel: () => Effect.fail(error),
        cancelDownload: () => Effect.fail(error),
        updateAcceleration: () => Effect.fail(error),
        updateModelUnloadTimeout: () => Effect.fail(error),
        transcribe,
        startStream: () => Effect.fail(error),
        detectSpeech: () => Effect.fail(error),
        removeModel: () => Effect.fail(error),
      });
      const api = HttpApi.make("environment").add(EnvironmentVoiceHttpApi);
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(Layer.mock(OpenRouterSignIn.OpenRouterSignIn)({})),
          Layer.provide(Layer.mock(MathSpeech.MathSpeech)({})),
          Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
          Layer.provide(Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({})),
          Layer.provide(principal(AuthOrchestrationOperateScope)),
          Layer.provide(service),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(dependencies),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const request = new Request("http://localhost/api/voice/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body:
          "malformedOptions" in options
            ? new Uint8Array([255, 255, 255, 255])
            : encodeSpeechPcmRequest(new Uint8Array(3), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      const decode = vi.spyOn(request, "arrayBuffer");
      if ("oversized" in options)
        request.headers.set(
          "content-length",
          String(SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 5),
        );
      const context = yield* Layer.build(Layer.mergeAll(dependencies, NodeServices.layer));
      const response = yield* Effect.promise(() => handler(request, context));
      if ("oversized" in options) expect(decode).not.toHaveBeenCalled();
      if ("malformedOptions" in options || "oversized" in options) {
        expect(transcribe).not.toHaveBeenCalled();
      } else {
        expect(transcribe).toHaveBeenCalledWith(
          new Uint8Array(3),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        );
      }
      expect(response.status).toBe(400);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        code: "invalid_request",
        reason,
      });
    }),
);

effectIt.effect("tells the client why transcript cleanup failed", () =>
  Effect.gen(function* () {
    const detail = "OpenCode returned invalid structured output.";
    const failingCleanup = Layer.mergeAll(
      dependencies,
      Layer.succeed(
        TextGeneration.TextGeneration,
        TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("not used"),
          generatePrContent: () => Effect.die("not used"),
          generateBranchName: () => Effect.die("not used"),
          generateThreadTitle: () => Effect.die("not used"),
          generateReviewGuide: () => Effect.die("not used"),
          generateTranscriptionPostProcessing: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateTranscriptionPostProcessing",
                detail,
              }),
            ),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
        Layer.provide(speechHttpApiLayer),
        Layer.provide(principal(AuthOrchestrationOperateScope)),
        Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
        Layer.provide(failingCleanup),
        // Cleanup makes a real temporary directory; the HTTP services only carry a no-op filesystem.
        Layer.provide(NodeServices.layer),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const context = yield* Layer.build(Layer.mergeAll(failingCleanup, NodeServices.layer));
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/post-process", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            options: {
              speechCustomWords: [],
              speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
            },
            transcript: "um so hello world",
            draft: { text: "", selection: { start: 0, end: 0 } },
          }),
        }),
        context,
      ),
    );
    expect(response.ok).toBe(false);
    expect(yield* Effect.promise(() => response.text())).toContain(detail);
  }),
);

effectIt.live(
  "a minted orchestration bearer can transcribe and synthesize but cannot restart the engine",
  () =>
    Effect.gen(function* () {
      const authLayer = EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "voice-http-bearer-" })),
      );
      const cancelled = Deferred.makeUnsafe<void>();
      const routes = HttpApiBuilder.layer(
        HttpApi.make("environment").add(EnvironmentVoiceHttpApi),
      ).pipe(
        Layer.provide(speechHttpApiLayer),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(TtsService.TtsService)({
              synthesize: () => Effect.succeed(new Uint8Array(0)),
              stream: () =>
                Effect.succeed(
                  Stream.succeed(new Uint8Array([3, 4])).pipe(
                    Stream.concat(Stream.fromEffect(Effect.never)),
                    Stream.ensuring(Deferred.succeed(cancelled, undefined)),
                  ),
                ),
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(SpeechService.SpeechService)({
            transcribe: () => Effect.succeed("fixture transcription"),
          }),
        ),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(authLayer),
        ),
      );
      const auth = yield* Effect.service(EnvironmentAuth.EnvironmentAuth).pipe(
        Effect.provide(context),
      );
      const session = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
      const address = (yield* HttpServer.HttpServer).address as NetAddress.InetAddress;
      const base = `http://127.0.0.1:${address.port}/api/voice/`;
      const call = (path: string, request: RequestInit = {}) =>
        Effect.promise(() =>
          fetch(new URL(path, base), {
            ...request,
            headers: { ...request.headers, authorization: `Bearer ${session.token}` },
          }),
        );

      const transcribed = yield* call("transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(transcribed.status).toBe(200);
      expect(yield* Effect.promise(() => transcribed.json())).toEqual({
        text: "fixture transcription",
      });
      expect(
        (yield* call("tts/synthesize", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "fixture" }),
        })).status,
      ).toBe(200);
      // @effect-diagnostics-next-line abortControllerInEffect:off - Disconnect the HTTP client independently of the test fiber.
      const controller = new AbortController();
      const streamed = yield* call("tts/synthesize/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "fixture" }),
        signal: controller.signal,
      });
      expect(streamed.status).toBe(200);
      expect(streamed.headers.get("content-type")).toBe("application/octet-stream");
      const reader = streamed.body!.getReader();
      expect((yield* Effect.promise(() => reader.read())).value).toEqual(new Uint8Array([3, 4]));
      controller.abort();
      yield* Deferred.await(cancelled);
      expect((yield* call("engine/status")).status).toBe(200);
      expect((yield* call("engine/restart", { method: "POST" })).status).toBe(403);
      yield* auth.revokeSession(session.sessionId);
      expect((yield* call("engine/status")).status).toBe(401);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer),
      ),
    ),
);

effectIt.effect("streams TTS for a voice-only engine session", () =>
  Effect.gen(function* () {
    const fixture = Layer.mergeAll(
      dependencies,
      Layer.mock(TtsService.TtsService)({
        stream: () => Effect.succeed(Stream.make(new Uint8Array([1, 2, 3]))),
      }),
      Layer.mock(SpeechService.SpeechService)({}),
      NodeServices.layer,
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
        Layer.provide(speechHttpApiLayer),
        Layer.provide(principal(AuthTessVoiceScope)),
        Layer.provide(fixture),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const context = yield* Layer.build(fixture);
    const response = yield* Effect.promise(() =>
      handler(
        new Request(`http://localhost${ENVIRONMENT_TTS_STREAM_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello" }),
        }),
        context,
      ),
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  }).pipe(Effect.scoped),
);

effectIt.effect("forwards Tess voice operations to her active host without local fallback", () =>
  Effect.gen(function* () {
    const posts: Array<{ operation: string; payload: unknown }> = [];
    const localStatus = vi.fn();
    const localUpdate = vi.fn(() => Effect.succeed({ supported: false as const, reason: "local" }));
    const localSynthesize = vi.fn(() => Effect.succeed(new Uint8Array([9])));
    const localUnload = vi.fn(() =>
      Effect.succeed({
        sttRssBytes: 0,
        vadRssBytes: 0,
        ttsRssBytes: 0,
        sidecarRssBytes: 0,
        totalRssBytes: 0,
        budgetBytes: 1,
        sttLoaded: false,
        vadLoaded: false,
        ttsLoaded: false,
        sidecarLoaded: false,
        underBudget: true,
      }),
    );
    let remoteFails = false;
    const forwardingDependencies = Layer.mergeAll(
      dependencies,
      Layer.mock(TessActiveHostProxy)({
        postIfInactive: (operation, payload) =>
          Effect.sync(() => {
            posts.push({ operation, payload });
            if (remoteFails) return { status: 503, body: { error: "tts_operation_failed" } };
            if (operation === "ttsSynthesize") {
              return {
                status: 200,
                body: { result: { audioBase64: Buffer.from([1, 2, 3]).toString("base64") } },
              };
            }
            if (operation === "ttsUnload") {
              return {
                status: 200,
                body: {
                  result: {
                    sttRssBytes: 0,
                    vadRssBytes: 0,
                    ttsRssBytes: 0,
                    sidecarRssBytes: 0,
                    totalRssBytes: 0,
                    budgetBytes: 1,
                    sttLoaded: false,
                    vadLoaded: false,
                    ttsLoaded: false,
                    sidecarLoaded: false,
                    underBudget: true,
                  },
                },
              };
            }
            return { status: 200, body: { result: { supported: false, reason: "active-host" } } };
          }),
      }),
      Layer.mock(VoiceMemoryCoordinator.VoiceMemoryCoordinator)({
        reportSync: () => undefined,
        setActiveSync: () => undefined,
        unloadAll: Effect.suspend(() => localUnload()),
      }),
      Layer.mock(TtsService.TtsService)({
        status: Effect.suspend(() => {
          localStatus();
          return Effect.succeed({ supported: false as const, reason: "local" });
        }),
        models: Effect.succeed({ models: [] }),
        downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
        selectModel: () => Effect.succeed({ models: [] }),
        cancelDownload: () => Effect.succeed({ models: [] }),
        removeModel: () => Effect.succeed({ models: [] }),
        updateSettings: localUpdate,
        synthesize: localSynthesize,
        unload: Effect.void,
      }),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
        Layer.provide(speechHttpApiLayer),
        Layer.provide(principal(AuthOrchestrationOperateScope, AuthSettingsWriteScope)),
        Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
        Layer.provide(forwardingDependencies),
        Layer.provide(NodeServices.layer),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const context = yield* Layer.build(Layer.mergeAll(forwardingDependencies, NodeServices.layer));

    const statusResponse = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/voice/tts/status"), context),
    );
    expect(statusResponse.status).toBe(200);
    expect(yield* Effect.promise(() => statusResponse.json())).toMatchObject({
      supported: false,
      reason: "active-host",
    });

    const updateResponse = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/tts/settings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rate: 1.2 }),
        }),
        context,
      ),
    );
    expect(updateResponse.status).toBe(200);

    const audioResponse = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/tts/synthesize", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello" }),
        }),
        context,
      ),
    );
    expect(audioResponse.status).toBe(200);
    expect(new Uint8Array(yield* Effect.promise(() => audioResponse.arrayBuffer()))).toEqual(
      new Uint8Array([1, 2, 3]),
    );

    const unloadResponse = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/voice/tts/unload", { method: "POST" }), context),
    );
    expect(unloadResponse.status).toBe(200);
    expect(yield* Effect.promise(() => unloadResponse.json())).toMatchObject({
      ttsLoaded: false,
      sidecarLoaded: false,
      underBudget: true,
    });

    expect(posts).toEqual([
      { operation: "ttsStatus", payload: undefined },
      { operation: "ttsUpdateSettings", payload: { rate: 1.2 } },
      { operation: "ttsSynthesize", payload: { text: "hello" } },
      { operation: "ttsUnload", payload: undefined },
    ]);
    expect(localStatus).not.toHaveBeenCalled();
    expect(localUpdate).not.toHaveBeenCalled();
    expect(localSynthesize).not.toHaveBeenCalled();
    expect(localUnload).not.toHaveBeenCalled();

    remoteFails = true;
    const failedResponse = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/voice/tts/status"), context),
    );
    expect(failedResponse.status).toBe(500);
    expect(localStatus).not.toHaveBeenCalled();
  }),
);
