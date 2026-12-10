import { SpeechSynthesisError } from "@t3tools/contracts";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthTessVoiceScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type EnvironmentSpeechModels,
<<<<<<< HEAD
  EnvironmentTtsModelDownload,
  EnvironmentTtsModels,
  EnvironmentTtsStatus,
  VoiceMemoryTelemetry,
=======
  type SpeechSynthesisCatalog,
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
  EnvironmentVoiceBodyLimit,
  requiredScopesForServerSettingsPatch,
  TextGenerationError,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechService from "./SpeechService.ts";
<<<<<<< HEAD
import * as TessVoiceSidecar from "./TessVoiceSidecar.ts";
import * as TtsService from "./TtsService.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";
import * as VoiceModulesService from "./VoiceModulesService.ts";
import * as VoiceProfileService from "./VoiceProfileService.ts";
import * as WakeWordService from "./WakeWordService.ts";
import { TessActiveHostProxy } from "../tess/activeHostProxy.ts";
=======
import * as MathSpeech from "./MathSpeech.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

const parseAudio = Option.liftThrowable(decodeSpeechPcmRequest);
const isTextGenerationError = Schema.is(TextGenerationError);

// The body is buffered in memory, so it keeps a bound: about 4.6 hours of 16 kHz Float32 PCM,
// far past any dictation, rather than the default API limit.
const MAX_TRANSCRIBE_BODY_BYTES = 1024 * 1024 * 1024;

const bodyLimit = Layer.succeed(EnvironmentVoiceBodyLimit, (effect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > MAX_TRANSCRIBE_BODY_BYTES)
      return yield* failEnvironmentInvalidRequest("invalid_audio");
    return yield* effect.pipe(
      Effect.provideService(
        HttpServerRequest.MaxBodySize,
        ByteSize.bytes(MAX_TRANSCRIBE_BODY_BYTES),
      ),
    );
  }),
);

const mapTtsError = <A, R>(effect: Effect.Effect<A, TtsService.TtsError, R>) =>
  effect.pipe(
    Effect.catchTags({
      TtsBusyError: () => failEnvironmentInvalidRequest("speech_busy"),
      TtsDownloadCancelledError: () => failEnvironmentInvalidRequest("speech_busy"),
      TtsModelNotFoundError: () => failEnvironmentInvalidRequest("invalid_command"),
      TtsOperationError: (error) => failEnvironmentInternal("internal_error", error),
    }),
  );

type ForwardedTtsOperation = Parameters<TessActiveHostProxy["Service"]["postIfInactive"]>[0];

const forwardedProxyError = (body: unknown) => {
  if (typeof body !== "object" || body === null) return undefined;
  const error = Reflect.get(body, "error");
  return typeof error === "string" ? error : undefined;
};

const failForwardedTts = (status: number, body: unknown) => {
  const error = forwardedProxyError(body);
  if (error === "speech_busy") return failEnvironmentInvalidRequest("speech_busy");
  if (error === "invalid_command" || error === "invalid_request") {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return failEnvironmentInternal(
    "internal_error",
    new Error(`Tess's active host voice operation failed with HTTP ${status}.`),
  );
};

const decodeForwardedResult = <A>(
  schema: Schema.ConstraintDecoder<A>,
  body: unknown,
): Effect.Effect<A, Schema.SchemaError> =>
  // eslint-disable-next-line t3code/no-inline-schema-compile -- the result schema is a parameter to this generic helper.
  Schema.decodeUnknownEffect(Schema.Struct({ result: schema }))(body).pipe(
    Effect.map((decoded) => decoded.result),
  );

const mapForwardedDecodeError = (error: Schema.SchemaError) =>
  failEnvironmentInternal("internal_error", error);

const mapSpeechError = <A, R>(effect: Effect.Effect<A, SpeechService.SpeechError, R>) =>
  effect.pipe(
    Effect.catchTags({
      SpeechInvalidAudioError: () => failEnvironmentInvalidRequest("invalid_audio"),
      SpeechUnsupportedPlatformError: () => failEnvironmentInvalidRequest("speech_unavailable"),
      SpeechBusyError: () => failEnvironmentInvalidRequest("speech_busy"),
      SpeechDownloadCancelledError: () => failEnvironmentInvalidRequest("speech_busy"),
      SpeechModelNotFoundError: () => failEnvironmentInvalidRequest("invalid_command"),
      SpeechOperationError: (error) => failEnvironmentInternal("internal_error", error),
    }),
  );

// A linked model's origin is a path on this machine; only filesystem readers may see it.
// Untraced: it runs inside each handler's own span.
const withoutHostPaths = Effect.fnUntraced(function* <Fields extends EnvironmentSpeechModels>({
  models,
  ...fields
}: Fields) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  return {
    ...fields,
    models: session.scopes.has(AuthFilesystemReadScope)
      ? models
      : models.map(({ linkedFrom: _, ...model }) => model),
  };
});

// Untraced: it runs inside each handler's own span.
const withoutCatalogHostPaths = Effect.fnUntraced(function* (catalog: SpeechSynthesisCatalog) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (session.scopes.has(AuthFilesystemReadScope)) return catalog;
  return {
    ...catalog,
    models: catalog.models.map(({ install, ...model }) => {
      if (!install) return model;
      const { linkedFrom: _, ...visible } = install;
      return { ...model, install: visible };
    }),
  };
});

const OPENROUTER_CALLBACK_PATH = "/api/voice/cloud/openrouter/callback";

/** OpenRouter returns only to https, or to this machine over http. */
function isOpenRouterCallback(value: string) {
  try {
    const url = new URL(value);
    return (
      url.pathname === OPENROUTER_CALLBACK_PATH &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost"))
    );
  } catch {
    return false;
  }
}

const SIGN_IN_PAGE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

function signInPage(title: string, detail: string) {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`;
}

export const speechHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  Effect.fnUntraced(function* (handlers) {
    const speech = yield* SpeechService.SpeechService;
    const cloud = yield* CloudSpeech.CloudSpeech;
    const openRouter = yield* OpenRouterSignIn.OpenRouterSignIn;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
    // Estimated words can be timed on this environment once its word timing model is installed.
    const withWordTiming = Effect.fnUntraced(function* (catalog: SpeechSynthesisCatalog) {
      if (catalog.wordTimings === "provider") return catalog;
      const wordTimingModel = yield* local.wordTiming;
      return wordTimingModel ? { ...catalog, wordTimingModel } : catalog;
    });
    const synthesisStreams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
    const mathSpeech = yield* MathSpeech.MathSpeech;
    const mapInstallError = <A, R>(
      effect: Effect.Effect<A, LocalSpeechSynthesis.LocalSynthesisInstallError, R>,
    ) =>
      effect.pipe(
        Effect.catchTags({
          LocalSynthesisUnknownModel: () => failEnvironmentInvalidRequest("invalid_command"),
          LocalSynthesisModelNotFound: () => failEnvironmentInvalidRequest("invalid_command"),
          LocalSynthesisBusy: () => failEnvironmentInvalidRequest("speech_busy"),
          LocalSynthesisUnsupportedPlatform: () =>
            failEnvironmentInvalidRequest("speech_unavailable"),
          LocalSynthesisInstallFailed: (error) => failEnvironmentInternal("internal_error", error),
        }),
      );
    const postProcessing = yield* SpeechPostProcessing.SpeechPostProcessing;
    const tts = yield* TtsService.TtsService;
    const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
    const voiceModules = yield* VoiceModulesService.VoiceModulesService;
    const voiceProfiles = yield* VoiceProfileService.VoiceProfileService;
    const wake = yield* WakeWordService.WakeWordService;
    const engine = yield* TessVoiceSidecar.TessVoiceSidecar;
    const tessActiveHost = yield* TessActiveHostProxy;
    const forwardTts = Effect.fnUntraced(function* <A, LR>(
      operation: ForwardedTtsOperation,
      payload: unknown,
      schema: Schema.ConstraintDecoder<A>,
      local: () => Effect.Effect<A, TtsService.TtsError, LR>,
    ) {
      const forwarded = yield* tessActiveHost
        .postIfInactive(operation, payload)
        .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
      if (forwarded === null) return yield* local().pipe(mapTtsError);
      if (forwarded.status !== 200) {
        return yield* failForwardedTts(forwarded.status, forwarded.body);
      }
      return yield* decodeForwardedResult(schema, forwarded.body).pipe(
        Effect.catch((error) => mapForwardedDecodeError(error)),
      );
    });
    const forwardTtsSynthesize = Effect.fnUntraced(function* (
      payload: Parameters<TtsService.TtsService["Service"]["synthesize"]>[0],
    ) {
      const forwarded = yield* tessActiveHost
        .postIfInactive("ttsSynthesize", payload)
        .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
      if (forwarded === null) return yield* tts.synthesize(payload).pipe(mapTtsError);
      if (forwarded.status !== 200) {
        return yield* failForwardedTts(forwarded.status, forwarded.body);
      }
      const decoded = yield* decodeForwardedResult(
        Schema.Struct({ audioBase64: Schema.String }),
        forwarded.body,
      ).pipe(Effect.catch((error) => mapForwardedDecodeError(error)));
      return yield* Effect.fromResult(Base64.decode(decoded.audioBase64)).pipe(
        Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
      );
    });
    const guard = Effect.fnUntraced(function* (
      endpoint: string,
      scope: AuthEnvironmentScope = AuthOrchestrationOperateScope,
    ) {
      yield* annotateEnvironmentRequest(endpoint);
      yield* requireEnvironmentScope(scope);
    });
    const guardVoice = Effect.fnUntraced(function* (endpoint: string) {
      const session = yield* EnvironmentAuthenticatedPrincipal;
      if (session.scopes.has(AuthTessVoiceScope)) yield* annotateEnvironmentRequest(endpoint);
      else yield* guard(endpoint);
    });
    return handlers
      .handle(
<<<<<<< HEAD
        "voiceEngineStatus",
        Effect.fn("environment.voice.engineStatus")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* engine.status;
        }),
      )
      .handle(
        "restartVoiceEngine",
        Effect.fn("environment.voice.restartEngine")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* engine.restart;
=======
        "synthesisModels",
        Effect.fn("environment.voice.synthesisModels")(function* (args) {
          yield* guard(args.endpoint.identifier);
          const catalog =
            args.params.provider === "local"
              ? yield* local.catalog.pipe(Effect.flatMap(withoutCatalogHostPaths))
              : yield* cloud.synthesisModels(args.params.provider).pipe(
                  Effect.catchTags({
                    SpeechSynthesisError: (error) =>
                      Effect.fail(
                        new SpeechSynthesisError({
                          provider: error.provider,
                          reason: error.reason,
                        }),
                      ),
                    ServerSettingsError: (error) =>
                      failEnvironmentInternal("internal_error", error),
                  }),
                );
          return yield* withWordTiming(catalog);
        }),
      )
      .handle(
        "startSynthesis",
        Effect.fn("environment.voice.startSynthesis")(function* (args) {
          yield* guard(args.endpoint.identifier);
          const token = yield* synthesisStreams.start(args.params.provider, args.payload).pipe(
            Effect.catchTags({
              SpeechSynthesisError: (error) =>
                Effect.fail(
                  new SpeechSynthesisError({ provider: error.provider, reason: error.reason }),
                ),
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
          return { token };
        }),
      )
      .handle(
        "synthesisTimings",
        Effect.fn("environment.voice.synthesisTimings")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* synthesisStreams.timings(
            args.payload.token,
            args.payload.after,
            args.payload.levelsAfter,
          );
        }),
      )
      .handle(
        "speakMath",
        Effect.fn("environment.voice.speakMath")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return {
            words: yield* mathSpeech.speak(args.payload.formulas, args.payload.language),
          };
        }),
      )
      .handle(
        "prepareSynthesisModel",
        Effect.fn("environment.voice.prepareSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier);
          yield* local.prepare(args.payload.model);
        }),
      )
      .handle(
        "downloadSynthesisModel",
        Effect.fn("environment.voice.downloadSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .download(args.payload.modelId)
            .pipe(
              mapInstallError,
              Effect.flatMap(withoutCatalogHostPaths),
              Effect.flatMap(withWordTiming),
            );
        }),
      )
      .handle(
        "cancelSynthesisModel",
        Effect.fn("environment.voice.cancelSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .cancel(args.payload.modelId)
            .pipe(Effect.flatMap(withoutCatalogHostPaths), Effect.flatMap(withWordTiming));
        }),
      )
      .handle(
        "removeSynthesisModel",
        Effect.fn("environment.voice.removeSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .remove(args.payload.modelId)
            .pipe(
              mapInstallError,
              Effect.flatMap(withoutCatalogHostPaths),
              Effect.flatMap(withWordTiming),
            );
        }),
      )
      .handle(
        "linkSynthesisModels",
        Effect.fn("environment.voice.linkSynthesisModels")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // The request names a path on this machine and the result reveals what is there.
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* local.link(args.payload.path).pipe(mapInstallError);
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
        }),
      )
      .handle(
        "cloudKeys",
        Effect.fn("environment.voice.cloudKeys")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* cloud.configured.pipe(
            Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
          );
        }),
      )
      .handle(
        "setCloudKey",
        Effect.fn("environment.voice.setCloudKey")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // The key is a setting, so saving it needs what the same settings patch would.
          const { key } = args.payload;
          const value = key === null || Redacted.isRedacted(key) ? "" : key;
          for (const scope of requiredScopesForServerSettingsPatch({
            cloudSpeechCredentials: { [args.params.provider]: value },
          })) {
            yield* requireEnvironmentScope(scope);
          }
          yield* cloud
            .setKey(args.params.provider, args.payload.key)
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        }),
      )
      .handle(
        "startOpenRouterSignIn",
        Effect.fn("environment.voice.startOpenRouterSignIn")(function* (args) {
          // Signing in saves a key, so it needs what saving one does.
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          for (const scope of requiredScopesForServerSettingsPatch({
            cloudSpeechCredentials: { openrouter: "key" },
          }))
            yield* requireEnvironmentScope(scope);
          const { callbackUrl } = args.payload;
          if (callbackUrl !== null && !isOpenRouterCallback(callbackUrl))
            return yield* failEnvironmentInvalidRequest("invalid_command");
          const { label } = yield* environment.getDescriptor;
          return yield* openRouter.start({ callbackUrl, label: `T3 Code (${label})` });
        }),
      )
      .handle(
        "finishOpenRouterSignIn",
        Effect.fn("environment.voice.finishOpenRouterSignIn")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          yield* openRouter.finish(args.payload.state, args.payload.code);
        }),
      )
      .handle(
        "openRouterSignInStatus",
        Effect.fn("environment.voice.openRouterSignInStatus")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return { status: yield* openRouter.status(args.payload.state) };
        }),
      )
      .handleRaw(
        "openRouterCallback",
        Effect.fn("environment.voice.openRouterCallback")(function* ({ request }) {
          const url = new URL(request.url, "http://localhost");
          const state = url.searchParams.get("state");
          const code = url.searchParams.get("code");
          const outcome =
            state && code ? yield* openRouter.finish(state, code).pipe(Effect.result) : undefined;
          const signedIn = outcome?._tag === "Success";
          return HttpServerResponse.text(
            signInPage(
              signedIn ? "Signed in to OpenRouter" : "OpenRouter sign-in didn’t finish",
              signedIn
                ? "Return to T3 Code. You can close this tab."
                : outcome?._tag === "Failure"
                  ? outcome.failure.message
                  : "OpenRouter didn’t send a sign-in. Return to T3 Code and sign in again.",
            ),
            {
              status: signedIn ? 200 : 400,
              contentType: "text/html; charset=utf-8",
              headers: SIGN_IN_PAGE_HEADERS,
            },
          );
        }),
      )
      .handle(
        "cloudModels",
        Effect.fn("environment.voice.cloudModels")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return { models: yield* cloud.models };
        }),
      )
      .handle(
        "transcribeCloud",
        Effect.fn("environment.voice.transcribeCloud")(function* (args) {
          yield* guard(args.endpoint.identifier);
          const decoded = parseAudio(args.payload);
          if (Option.isNone(decoded)) return yield* failEnvironmentInvalidRequest("invalid_audio");
          const text = yield* cloud
            .transcribe(
              args.params.provider,
              decoded.value.pcm,
              decoded.value.options,
              args.query.model,
            )
            .pipe(
              Effect.catchTags({
                ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
                SpeechInvalidAudioError: () => failEnvironmentInvalidRequest("invalid_audio"),
              }),
            );
          return { text };
        }),
      )
      .handle(
        "status",
        Effect.fn("environment.voice.status")(function* (args) {
<<<<<<< HEAD
          yield* guardVoice(args.endpoint.name);
=======
          yield* guard(args.endpoint.identifier);
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
          return yield* speech.status.pipe(mapSpeechError);
        }),
      )
      .handle(
        "prepareModel",
        Effect.fn("environment.voice.prepareModel")(function* (args) {
          yield* guard(args.endpoint.identifier);
          yield* speech.prepareModel.pipe(mapSpeechError);
        }),
      )
      .handle(
        "unloadModel",
        Effect.fn("environment.voice.unloadModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          yield* speech.unloadModel().pipe(mapSpeechError);
        }),
      )
      .handle(
        "models",
        Effect.fn("environment.voice.models")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* speech
            .models(args.query.benchmarks === "1")
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "downloadModel",
        Effect.fn("environment.voice.downloadModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .downloadModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "selectModel",
        Effect.fn("environment.voice.selectModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .selectModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "cancelModelDownload",
        Effect.fn("environment.voice.cancelModelDownload")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .cancelDownload(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "removeModel",
        Effect.fn("environment.voice.removeModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .removeModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "linkModels",
        Effect.fn("environment.voice.linkModels")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // The request names a path on this machine and the result reveals what is there.
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* speech.linkModels(args.payload.path).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateAcceleration",
        Effect.fn("environment.voice.updateAcceleration")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech.updateAcceleration(args.payload.acceleration).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateModelUnloadTimeout",
        Effect.fn("environment.voice.updateModelUnloadTimeout")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech.updateModelUnloadTimeout(args.payload.timeout).pipe(mapSpeechError);
        }),
      )
      .handle(
        "transcribe",
        Effect.fn("environment.voice.transcribe")(function* (args) {
<<<<<<< HEAD
          yield* guardVoice(args.endpoint.name);
=======
          yield* guard(args.endpoint.identifier);
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
          const decoded = parseAudio(args.payload);
          if (Option.isNone(decoded)) return yield* failEnvironmentInvalidRequest("invalid_audio");
          const text = yield* speech
            .transcribe(decoded.value.pcm, decoded.value.options)
            .pipe(mapSpeechError);
          return { text };
        }),
      )
      .handle(
        "postProcess",
        Effect.fn("environment.voice.postProcess")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* postProcessing
            .process(args.payload)
            .pipe(
              Effect.catch((error) =>
                failEnvironmentInternal(
                  "internal_error",
                  error,
                  isTextGenerationError(error.cause) ? error.cause.detail : undefined,
                ),
              ),
            );
        }),
      )
      .handle(
        "detectSpeech",
        Effect.fn("environment.voice.detectSpeech")(function* (args) {
          yield* guardVoice(args.endpoint.name);
          return yield* speech.detectSpeech(args.payload).pipe(mapSpeechError);
        }),
      )
      .handle(
        "ttsStatus",
        Effect.fn("environment.voice.ttsStatus")(function* (args) {
          yield* guardVoice(args.endpoint.name);
          return yield* forwardTts("ttsStatus", undefined, EnvironmentTtsStatus, () => tts.status);
        }),
      )
      .handle(
        "ttsModels",
        Effect.fn("environment.voice.ttsModels")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* forwardTts("ttsModels", undefined, EnvironmentTtsModels, () => tts.models);
        }),
      )
      .handle(
        "downloadTtsModel",
        Effect.fn("environment.voice.downloadTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* forwardTts(
            "ttsDownloadModel",
            args.payload,
            EnvironmentTtsModelDownload,
            () => tts.downloadModel(args.payload.modelId),
          );
        }),
      )
      .handle(
        "selectTtsModel",
        Effect.fn("environment.voice.selectTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* forwardTts("ttsSelectModel", args.payload, EnvironmentTtsModels, () =>
            tts.selectModel(args.payload.modelId),
          );
        }),
      )
      .handle(
        "cancelTtsModelDownload",
        Effect.fn("environment.voice.cancelTtsModelDownload")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* forwardTts(
            "ttsCancelModelDownload",
            args.payload,
            EnvironmentTtsModels,
            () => tts.cancelDownload(args.payload.modelId),
          );
        }),
      )
      .handle(
        "removeTtsModel",
        Effect.fn("environment.voice.removeTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* forwardTts("ttsRemoveModel", args.payload, EnvironmentTtsModels, () =>
            tts.removeModel(args.payload.modelId),
          );
        }),
      )
      .handle(
        "updateTtsSettings",
        Effect.fn("environment.voice.updateTtsSettings")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* forwardTts("ttsUpdateSettings", args.payload, EnvironmentTtsStatus, () =>
            tts.updateSettings(args.payload),
          );
        }),
      )
      .handle(
        "unloadVoiceModels",
        Effect.fn("environment.voice.unloadVoiceModels")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* forwardTts(
            "ttsUnload",
            undefined,
            VoiceMemoryTelemetry,
            () => memory.unloadAll,
          );
        }),
      )
      .handle(
        "synthesizeTts",
        Effect.fn("environment.voice.synthesizeTts")(function* (args) {
          yield* guardVoice(args.endpoint.name);
          return yield* forwardTtsSynthesize(args.payload);
        }),
      )
      .handle(
        "streamTts",
        Effect.fn("environment.voice.streamTts")(function* (args) {
          yield* guardVoice(args.endpoint.name);
          return yield* tts.stream(args.payload).pipe(mapTtsError);
        }),
      )
      .handle(
        "wakeStatus",
        Effect.fn("environment.voice.wakeStatus")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* wake.status;
        }),
      )
      .handle(
        "updateWakeSettings",
        Effect.fn("environment.voice.updateWakeSettings")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* wake.updateSettings(args.payload);
        }),
      )
      .handle(
        "saveWakeRecording",
        Effect.fn("environment.voice.saveWakeRecording")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* wake.saveRecording(args.payload);
        }),
      )
      .handle(
        "clearWakeRecordings",
        Effect.fn("environment.voice.clearWakeRecordings")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* wake.clearRecordings();
        }),
      )
      .handle(
        "selectPersonalSpeechModel",
        Effect.fn("environment.voice.selectPersonalSpeechModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech.selectPersonalModel(args.payload).pipe(mapSpeechError);
        }),
      )
      .handle(
        "analyzeProsody",
        Effect.fn("environment.voice.analyzeProsody")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.analyzeProsody(args.payload);
        }),
      )
      .handle(
        "parseExpressiveSpeech",
        Effect.fn("environment.voice.parseExpressiveSpeech")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.parseExpressive(args.payload);
        }),
      )
      .handle(
        "verifySpeaker",
        Effect.fn("environment.voice.verifySpeaker")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.verifySpeaker(args.payload, args.query);
        }),
      )
      .handle(
        "voiceProfileState",
        Effect.fn("environment.voice.voiceProfileState")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceProfiles.state;
        }),
      )
      .handle(
        "updateVoiceProfileSettings",
        Effect.fn("environment.voice.updateVoiceProfileSettings")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.updateSettings(args.payload);
        }),
      )
      .handle(
        "observeVoiceProfile",
        Effect.fn("environment.voice.observeVoiceProfile")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceProfiles.observe(args.payload, args.query.source);
        }),
      )
      .handle(
        "matchVoiceSpeaker",
        Effect.fn("environment.voice.matchVoiceSpeaker")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceProfiles.matchSpeaker(args.payload);
        }),
      )
      .handle(
        "listVoiceProfileClips",
        Effect.fn("environment.voice.listVoiceProfileClips")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceProfiles.listClips(args.query);
        }),
      )
      .handle(
        "renameVoiceProfile",
        Effect.fn("environment.voice.renameVoiceProfile")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.renameProfile(args.params.profileId, args.payload);
        }),
      )
      .handle(
        "setVoiceProfileOwner",
        Effect.fn("environment.voice.setVoiceProfileOwner")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.setOwner(args.params.profileId);
        }),
      )
      .handle(
        "mergeVoiceProfiles",
        Effect.fn("environment.voice.mergeVoiceProfiles")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.mergeProfiles(args.payload);
        }),
      )
      .handle(
        "splitVoiceProfile",
        Effect.fn("environment.voice.splitVoiceProfile")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.splitProfile(args.params.profileId, args.payload);
        }),
      )
      .handle(
        "deleteVoiceProfile",
        Effect.fn("environment.voice.deleteVoiceProfile")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.deleteProfile(args.params.profileId);
        }),
      )
      .handle(
        "clearVoiceProfiles",
        Effect.fn("environment.voice.clearVoiceProfiles")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* voiceProfiles.clearAll;
        }),
      );
  }),
).pipe(Layer.provide(bodyLimit), Layer.provide(SpeechPostProcessing.layer));
