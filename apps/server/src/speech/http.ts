import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type EnvironmentSpeechModels,
  EnvironmentVoiceBodyLimit,
  requiredScopesForServerSettingsPatch,
  SPEECH_MAX_OPTIONS_BYTES,
  TextGenerationError,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as SpeechService from "./SpeechService.ts";
import * as TessVoiceSidecar from "./TessVoiceSidecar.ts";
import * as TtsService from "./TtsService.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";
import * as VoiceModulesService from "./VoiceModulesService.ts";
import * as VoiceProfileService from "./VoiceProfileService.ts";
import * as WakeWordService from "./WakeWordService.ts";

const MAX_TRANSCRIBE_BODY_BYTES = SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 4;
const parseAudio = Option.liftThrowable(decodeSpeechPcmRequest);
const isTextGenerationError = Schema.is(TextGenerationError);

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

export const speechHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  Effect.fnUntraced(function* (handlers) {
    const speech = yield* SpeechService.SpeechService;
    const cloud = yield* CloudSpeech.CloudSpeech;
    const postProcessing = yield* SpeechPostProcessing.SpeechPostProcessing;
    const tts = yield* TtsService.TtsService;
    const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
    const voiceModules = yield* VoiceModulesService.VoiceModulesService;
    const voiceProfiles = yield* VoiceProfileService.VoiceProfileService;
    const wake = yield* WakeWordService.WakeWordService;
    const engine = yield* TessVoiceSidecar.TessVoiceSidecar;
    const guard = Effect.fnUntraced(function* (
      endpoint: string,
      scope: AuthEnvironmentScope = AuthOrchestrationOperateScope,
    ) {
      yield* annotateEnvironmentRequest(endpoint);
      yield* requireEnvironmentScope(scope);
    });
    return handlers
      .handle(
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
        }),
      )
      .handle(
        "cloudKeys",
        Effect.fn("environment.voice.cloudKeys")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* cloud.configured.pipe(
            Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
          );
        }),
      )
      .handle(
        "setCloudKey",
        Effect.fn("environment.voice.setCloudKey")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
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
        "cloudModels",
        Effect.fn("environment.voice.cloudModels")(function* (args) {
          yield* guard(args.endpoint.name);
          return { models: yield* cloud.models };
        }),
      )
      .handle(
        "transcribeCloud",
        Effect.fn("environment.voice.transcribeCloud")(function* (args) {
          yield* guard(args.endpoint.name);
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
          yield* guard(args.endpoint.name);
          return yield* speech.status.pipe(mapSpeechError);
        }),
      )
      .handle(
        "prepareModel",
        Effect.fn("environment.voice.prepareModel")(function* (args) {
          yield* guard(args.endpoint.name);
          yield* speech.prepareModel.pipe(mapSpeechError);
        }),
      )
      .handle(
        "models",
        Effect.fn("environment.voice.models")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* speech
            .models(args.query.benchmarks === "1")
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "downloadModel",
        Effect.fn("environment.voice.downloadModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech
            .downloadModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "selectModel",
        Effect.fn("environment.voice.selectModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech
            .selectModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "cancelModelDownload",
        Effect.fn("environment.voice.cancelModelDownload")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech
            .cancelDownload(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "removeModel",
        Effect.fn("environment.voice.removeModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech
            .removeModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "linkModels",
        Effect.fn("environment.voice.linkModels")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          // The request names a path on this machine and the result reveals what is there.
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* speech.linkModels(args.payload.path).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateAcceleration",
        Effect.fn("environment.voice.updateAcceleration")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech.updateAcceleration(args.payload.acceleration).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateModelUnloadTimeout",
        Effect.fn("environment.voice.updateModelUnloadTimeout")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* speech.updateModelUnloadTimeout(args.payload.timeout).pipe(mapSpeechError);
        }),
      )
      .handle(
        "transcribe",
        Effect.fn("environment.voice.transcribe")(function* (args) {
          yield* guard(args.endpoint.name);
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
          yield* guard(args.endpoint.name);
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
          yield* guard(args.endpoint.name);
          return yield* speech.detectSpeech(args.payload).pipe(mapSpeechError);
        }),
      )
      .handle(
        "ttsStatus",
        Effect.fn("environment.voice.ttsStatus")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* tts.status.pipe(mapTtsError);
        }),
      )
      .handle(
        "ttsModels",
        Effect.fn("environment.voice.ttsModels")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* tts.models.pipe(mapTtsError);
        }),
      )
      .handle(
        "downloadTtsModel",
        Effect.fn("environment.voice.downloadTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* tts.downloadModel(args.payload.modelId).pipe(mapTtsError);
        }),
      )
      .handle(
        "selectTtsModel",
        Effect.fn("environment.voice.selectTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* tts.selectModel(args.payload.modelId).pipe(mapTtsError);
        }),
      )
      .handle(
        "cancelTtsModelDownload",
        Effect.fn("environment.voice.cancelTtsModelDownload")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* tts.cancelDownload(args.payload.modelId).pipe(mapTtsError);
        }),
      )
      .handle(
        "removeTtsModel",
        Effect.fn("environment.voice.removeTtsModel")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* tts.removeModel(args.payload.modelId).pipe(mapTtsError);
        }),
      )
      .handle(
        "updateTtsSettings",
        Effect.fn("environment.voice.updateTtsSettings")(function* (args) {
          yield* guard(args.endpoint.name, AuthSettingsWriteScope);
          return yield* tts.updateSettings(args.payload).pipe(mapTtsError);
        }),
      )
      .handle(
        "unloadVoiceModels",
        Effect.fn("environment.voice.unloadVoiceModels")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* memory.unloadAll;
        }),
      )
      .handle(
        "synthesizeTts",
        Effect.fn("environment.voice.synthesizeTts")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* tts.synthesize(args.payload).pipe(mapTtsError);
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
      )
      .handle(
        "failoverStatus",
        Effect.fn("environment.voice.failoverStatus")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.failoverStatus;
        }),
      )
      .handle(
        "failoverHeartbeat",
        Effect.fn("environment.voice.failoverHeartbeat")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.recordFailoverHeartbeat(args.payload);
        }),
      )
      .handle(
        "resetFailover",
        Effect.fn("environment.voice.resetFailover")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* voiceModules.resetFailover;
        }),
      );
  }),
).pipe(Layer.provide(bodyLimit), Layer.provide(SpeechPostProcessing.layer));
