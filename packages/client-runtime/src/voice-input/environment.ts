import type { SpeechSynthesisProvider, SpeechSynthesisRequest } from "@t3tools/contracts";
import {
  encodeSpeechPcmRequest,
  speechPcm16ToFloat32,
  type SpeechPcm,
} from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  CloudSpeechError,
  OpenRouterSignInError,
  SPEECH_STREAM_PATH,
  WAKE_WORD_STREAM_PATH,
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SpeechSynthesisError,
} from "@t3tools/contracts";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  EnvironmentSpeechModelDownload,
  EnvironmentTtsSettingsUpdateRequest,
  EnvironmentTtsSynthesizeRequest,
  SettingsSecretValue,
  SpeechAcceleration,
  SpeechModelUnloadTimeout,
  SpeechTranscriptionOptions,
  SpeechPostProcessingOptions,
  EnvironmentPersonalSpeechModelRequest,
  ParseExpressiveSpeechRequest,
  SpeakerVerificationRequest,
  TessVoiceProfileSettingsPatch,
  TessWakeModelSettingsPatch,
  VoiceProfileMergeRequest,
  VoiceProfileRenameRequest,
  VoiceProfileSplitRequest,
} from "@t3tools/contracts";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as DpopSigner from "../authorization/dpopSigner.ts";
import {
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { VoiceTranscriptionError } from "./transcription.ts";

const INFERENCE_OR_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const isCloudSpeechError = Schema.is(CloudSpeechError);
const isSpeechSynthesisError = Schema.is(SpeechSynthesisError);
const isOpenRouterSignInError = Schema.is(OpenRouterSignInError);
type EnvironmentApiClient<G extends "voice" | "auth"> = Effect.Success<
  ReturnType<typeof makeEnvironmentHttpApiGroupClient<G>>
>;

const request = Effect.fn("clientRuntime.voiceInput.environmentRequest")(function* <
  A,
  E,
  G extends "voice" | "auth",
>(input: {
  readonly group: G;
  readonly prepared: PreparedConnection;
  readonly method: "GET" | "POST" | "DELETE";
  readonly timeoutMs?: number;
  readonly canSend?: () => boolean;
  readonly path: (urls: ReturnType<typeof makeEnvironmentHttpApiUrlBuilder>[G]) => string;
  readonly run: (input: {
    readonly client: EnvironmentApiClient<G>;
    readonly headers: { readonly authorization?: string; readonly dpop?: string };
  }) => Effect.Effect<A, E>;
}) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    group: input.group,
    prepared: input.prepared,
    signer: yield* Effect.serviceOption(DpopSigner.DpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    method: input.method,
    url: input.path,
    timeoutMs: input.timeoutMs ?? 30_000,
    // Audio and credentials never follow a redirect to another host.
    requestInit: { redirect: "error" },
    request: (args) =>
      Effect.suspend(() => (input.canSend?.() === false ? Effect.interrupt : input.run(args))),
  });
});

export const getEnvironmentSpeechStatus = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.status(),
    run: ({ client, headers }) => client.status({ headers }),
  });

export const getCloudSpeechKeys = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.cloudKeys(),
    run: ({ client, headers }) => client.cloudKeys({ headers }),
  });

export const getCloudSpeechModels = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.cloudModels(),
    run: ({ client, headers }) => client.cloudModels({ headers }),
  });

export const requireCloudSpeechKey = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
) =>
  getCloudSpeechKeys(prepared).pipe(
    Effect.flatMap((keys) =>
      keys[provider]
        ? Effect.void
        : Effect.fail(
            new VoiceTranscriptionError({
              code: "unavailable",
              message: new CloudSpeechError({ provider, reason: "missing-key" }).message,
            }),
          ),
    ),
  );

export const setCloudSpeechKey = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
  key: SettingsSecretValue | null,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.setCloudKey({ params: { provider } }),
    run: ({ client, headers }) =>
      client.setCloudKey({
        headers,
        params: { provider },
        payload: { key: typeof key === "string" ? Redacted.make(key) : key },
      }),
  });

/**
 * Starts signing in with OpenRouter on the environment, which creates and saves its key. OpenRouter
 * returns to the environment when it can reach it (https, or this machine); otherwise it shows a
 * code to finish with `finishOpenRouterSignIn`, and `pasteCode` is set.
 */
export const startOpenRouterSignIn = (prepared: PreparedConnection) => {
  let callbackUrl: string | null = null;
  return request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => {
      const callback = new URL(urls.openRouterCallback());
      callbackUrl =
        callback.protocol === "https:" || callback.hostname === "localhost"
          ? callback.toString()
          : null;
      return urls.startOpenRouterSignIn();
    },
    run: ({ client, headers }) =>
      client.startOpenRouterSignIn({ headers, payload: { callbackUrl } }),
  }).pipe(Effect.map((signIn) => ({ ...signIn, pasteCode: callbackUrl === null })));
};

/** Finishes an OpenRouter sign-in with the code OpenRouter showed. */
export const finishOpenRouterSignIn = (prepared: PreparedConnection, state: string, code: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.finishOpenRouterSignIn(),
    run: ({ client, headers }) =>
      client.finishOpenRouterSignIn({ headers, payload: { state, code } }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isOpenRouterSignInError(error.cause)
        ? error.cause
        : error,
    ),
  );

/** Where a started OpenRouter sign-in stands, such as signed in or expired. */
export const getOpenRouterSignInStatus = (prepared: PreparedConnection, state: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.openRouterSignInStatus(),
    run: ({ client, headers }) => client.openRouterSignInStatus({ headers, payload: { state } }),
  });

// Older servers read only Float32, so 16-bit PCM is widened for them before upload.
const uploadablePcm = (prepared: PreparedConnection, pcm: SpeechPcm) =>
  "s16le" in pcm && prepared.descriptor?.capabilities.voicePcm16 !== true
    ? speechPcm16ToFloat32(pcm.s16le)
    : pcm;

export const transcribeCloudPcm = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
  pcm: SpeechPcm,
  options: SpeechTranscriptionOptions,
  canSend: () => boolean,
  model?: CloudSpeechModelId,
) => {
  const query = model === undefined ? {} : { model };
  return request({
    group: "voice",
    prepared,
    method: "POST",
    canSend,
    timeoutMs: 130_000,
    path: (urls) => urls.transcribeCloud({ params: { provider }, query }),
    run: ({ client, headers }) =>
      client.transcribeCloud({
        headers,
        params: { provider },
        query,
        payload: encodeSpeechPcmRequest(uploadablePcm(prepared, pcm), options),
      }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isCloudSpeechError(error.cause)
        ? new VoiceTranscriptionError({
            code: "transcription-failed",
            message: error.cause.message,
          })
        : error,
    ),
  );
};

export const getEnvironmentSpeechStreamUrl = (prepared: PreparedConnection) => {
  let endpoint = prepared.httpBaseUrl;
  return request({
    group: "auth",
    prepared,
    method: "POST",
    path: (urls) => {
      endpoint = urls.webSocketTicketFor({ params: { use: "media" } });
      return endpoint;
    },
    run: ({ client, headers }) => client.webSocketTicketFor({ headers, params: { use: "media" } }),
  }).pipe(
    Effect.map(({ ticket }) => {
      const url = new URL(SPEECH_STREAM_PATH, endpoint);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("wsTicket", Redacted.value(ticket));
      return url.toString();
    }),
  );
};

export const getEnvironmentWakeStreamUrl = (prepared: PreparedConnection) => {
  let endpoint = prepared.httpBaseUrl;
  return request({
    group: "auth",
    prepared,
    method: "POST",
    path: (urls) => {
      endpoint = urls.webSocketTicketFor({ params: { use: "media" } });
      return endpoint;
    },
    run: ({ client, headers }) => client.webSocketTicketFor({ headers, params: { use: "media" } }),
  }).pipe(
    Effect.map(({ ticket }) => {
      const url = new URL(WAKE_WORD_STREAM_PATH, endpoint);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("wsTicket", Redacted.value(ticket));
      return url.toString();
    }),
  );
};

export const getEnvironmentSpeechModels = (
  prepared: PreparedConnection,
  includeBenchmarks = false,
) => {
  const query = includeBenchmarks ? { benchmarks: "1" as const } : {};
  return request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.models({ query }),
    run: ({ client, headers }) => client.models({ headers, query }),
  });
};

export const downloadEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.downloadModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.downloadModel({ headers, payload: { modelId } }),
  });

export const selectEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.selectModel(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.selectModel({ headers, payload: { modelId } });
    },
  });

export function getSpeechModelDownloadOutcome(
  download: EnvironmentSpeechModelDownload,
  modelId: string,
) {
  if (download.cancelled) return "incomplete";
  const model = download.models.find(({ id }) => id === modelId);
  if (model?.state !== "installed") return "incomplete";
  return model.active ? "already-selected" : "needs-selection";
}

/** Downloads a model and makes it the environment's transcription model on completion. */
export const installEnvironmentSpeechModel = Effect.fn(
  "clientRuntime.voiceInput.installEnvironmentSpeechModel",
)(function* (prepared: PreparedConnection, modelId: string) {
  const downloaded = yield* downloadEnvironmentSpeechModel(prepared, modelId);
  if (getSpeechModelDownloadOutcome(downloaded, modelId) !== "needs-selection") return downloaded;
  return yield* selectEnvironmentSpeechModel(prepared, modelId);
});

export const cancelEnvironmentSpeechModelDownload = (
  prepared: PreparedConnection,
  modelId: string,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.cancelModelDownload(),
    run: ({ client, headers }) => client.cancelModelDownload({ headers, payload: { modelId } }),
  });

export const transcribeEnvironmentPcm = (
  prepared: PreparedConnection,
  pcm: SpeechPcm,
  options: SpeechTranscriptionOptions,
  canSend: () => boolean,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.transcribe(),
    canSend,
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) =>
      client.transcribe({
        headers,
        payload: encodeSpeechPcmRequest(uploadablePcm(prepared, pcm), options),
      }),
  });

/** Sends the transcript and draft context to a provider on `prepared`; a separate opt-in. */
export const postProcessEnvironmentTranscript = (
  prepared: PreparedConnection,
  transcript: string,
  draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  },
  options: SpeechPostProcessingOptions,
  canSend: () => boolean,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.postProcess(),
    canSend,
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) =>
      client.postProcess({ headers, payload: { transcript, draft, options } }),
  });

export const updateEnvironmentSpeechAcceleration = (
  prepared: PreparedConnection,
  acceleration: SpeechAcceleration,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateAcceleration(),
    run: ({ client, headers }) => client.updateAcceleration({ headers, payload: { acceleration } }),
  });

export const updateEnvironmentSpeechModelUnloadTimeout = (
  prepared: PreparedConnection,
  timeout: SpeechModelUnloadTimeout,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateModelUnloadTimeout(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.updateModelUnloadTimeout({ headers, payload: { timeout } });
    },
  });

export const linkEnvironmentSpeechModels = (prepared: PreparedConnection, path: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.linkModels(),
    // Hashing several multi-gigabyte files takes longer than an ordinary request.
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.linkModels({ headers, payload: { path } }),
  });

export const removeEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.removeModel(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.removeModel({ headers, payload: { modelId } });
    },
  });

export const detectEnvironmentSpeechVad = (
  prepared: PreparedConnection,
  pcm: Uint8Array,
  canSend?: () => boolean,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.detectSpeech(),
    ...(canSend ? { canSend } : {}),
    timeoutMs: 15_000,
    run: ({ client, headers }) => client.detectSpeech({ headers, payload: pcm }),
  });

export const getEnvironmentVoiceEngineStatus = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.voiceEngineStatus(),
    run: ({ client, headers }) => client.voiceEngineStatus({ headers }),
  });

export const restartEnvironmentVoiceEngine = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.restartVoiceEngine(),
    run: ({ client, headers }) => client.restartVoiceEngine({ headers }),
  });

export const getEnvironmentTtsStatus = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.ttsStatus(),
    run: ({ client, headers }) => client.ttsStatus({ headers }),
  });

export const getEnvironmentTtsModels = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.ttsModels(),
    run: ({ client, headers }) => client.ttsModels({ headers }),
  });

export const downloadEnvironmentTtsModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.downloadTtsModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.downloadTtsModel({ headers, payload: { modelId } }),
  });

export const selectEnvironmentTtsModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.selectTtsModel(),
    run: ({ client, headers }) => client.selectTtsModel({ headers, payload: { modelId } }),
  });

export const cancelEnvironmentTtsModelDownload = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.cancelTtsModelDownload(),
    run: ({ client, headers }) => client.cancelTtsModelDownload({ headers, payload: { modelId } }),
  });

export const removeEnvironmentTtsModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.removeTtsModel(),
    run: ({ client, headers }) => client.removeTtsModel({ headers, payload: { modelId } }),
  });

export const updateEnvironmentTtsSettings = (
  prepared: PreparedConnection,
  patch: EnvironmentTtsSettingsUpdateRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateTtsSettings(),
    run: ({ client, headers }) => client.updateTtsSettings({ headers, payload: patch }),
  });

export const unloadEnvironmentVoiceModels = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.unloadVoiceModels(),
    run: ({ client, headers }) => client.unloadVoiceModels({ headers }),
  });

export const synthesizeEnvironmentTts = (
  prepared: PreparedConnection,
  payload: EnvironmentTtsSynthesizeRequest,
  canSend?: () => boolean,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.synthesizeTts(),
    ...(canSend ? { canSend } : {}),
    timeoutMs: 300_000,
    run: ({ client, headers }) => client.synthesizeTts({ headers, payload }),
  });

export const getEnvironmentWakeStatus = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.wakeStatus(),
    run: ({ client, headers }) => client.wakeStatus({ headers }),
  });

export const updateEnvironmentWakeSettings = (
  prepared: PreparedConnection,
  patch: TessWakeModelSettingsPatch,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateWakeSettings(),
    run: ({ client, headers }) => client.updateWakeSettings({ headers, payload: patch }),
  });

export const saveEnvironmentWakeRecording = (prepared: PreparedConnection, pcm: Uint8Array) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.saveWakeRecording(),
    timeoutMs: 15_000,
    run: ({ client, headers }) => client.saveWakeRecording({ headers, payload: pcm }),
  });

export const clearEnvironmentWakeRecordings = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.clearWakeRecordings(),
    run: ({ client, headers }) => client.clearWakeRecordings({ headers }),
  });

export const selectEnvironmentPersonalSpeechModel = (
  prepared: PreparedConnection,
  payload: EnvironmentPersonalSpeechModelRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.selectPersonalSpeechModel(),
    run: ({ client, headers }) => client.selectPersonalSpeechModel({ headers, payload }),
  });

export const analyzeEnvironmentProsody = (prepared: PreparedConnection, pcm: Uint8Array) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.analyzeProsody(),
    timeoutMs: 15_000,
    run: ({ client, headers }) => client.analyzeProsody({ headers, payload: pcm }),
  });

export const parseEnvironmentExpressiveSpeech = (
  prepared: PreparedConnection,
  payload: ParseExpressiveSpeechRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.parseExpressiveSpeech(),
    run: ({ client, headers }) => client.parseExpressiveSpeech({ headers, payload }),
  });

export const verifyEnvironmentSpeaker = (
  prepared: PreparedConnection,
  pcm: Uint8Array,
  query: SpeakerVerificationRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.verifySpeaker({ query }),
    timeoutMs: 20_000,
    run: ({ client, headers }) => client.verifySpeaker({ headers, query, payload: pcm }),
  });

export const getEnvironmentVoiceProfileState = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.voiceProfileState(),
    run: ({ client, headers }) => client.voiceProfileState({ headers }),
  });

export const updateEnvironmentVoiceProfileSettings = (
  prepared: PreparedConnection,
  payload: TessVoiceProfileSettingsPatch,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateVoiceProfileSettings(),
    run: ({ client, headers }) => client.updateVoiceProfileSettings({ headers, payload }),
  });

export const observeEnvironmentVoiceProfile = (
  prepared: PreparedConnection,
  pcm: Uint8Array,
  query: { readonly source?: "host_mic" | "remote_client" | "unknown" } = {},
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.observeVoiceProfile({ query }),
    timeoutMs: 20_000,
    run: ({ client, headers }) => client.observeVoiceProfile({ headers, query, payload: pcm }),
  });

export const matchEnvironmentVoiceSpeaker = (prepared: PreparedConnection, pcm: Uint8Array) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.matchVoiceSpeaker(),
    timeoutMs: 20_000,
    run: ({ client, headers }) => client.matchVoiceSpeaker({ headers, payload: pcm }),
  });

export const listEnvironmentVoiceProfileClips = (
  prepared: PreparedConnection,
  query: { readonly profileId?: string; readonly candidateId?: string } = {},
) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.listVoiceProfileClips({ query }),
    run: ({ client, headers }) => client.listVoiceProfileClips({ headers, query }),
  });

export const renameEnvironmentVoiceProfile = (
  prepared: PreparedConnection,
  profileId: string,
  payload: VoiceProfileRenameRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.renameVoiceProfile({ params: { profileId } }),
    run: ({ client, headers }) =>
      client.renameVoiceProfile({ headers, params: { profileId }, payload }),
  });

export const setEnvironmentVoiceProfileOwner = (prepared: PreparedConnection, profileId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.setVoiceProfileOwner({ params: { profileId } }),
    run: ({ client, headers }) => client.setVoiceProfileOwner({ headers, params: { profileId } }),
  });

export const mergeEnvironmentVoiceProfiles = (
  prepared: PreparedConnection,
  payload: VoiceProfileMergeRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.mergeVoiceProfiles(),
    run: ({ client, headers }) => client.mergeVoiceProfiles({ headers, payload }),
  });

export const splitEnvironmentVoiceProfile = (
  prepared: PreparedConnection,
  profileId: string,
  payload: VoiceProfileSplitRequest,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.splitVoiceProfile({ params: { profileId } }),
    run: ({ client, headers }) =>
      client.splitVoiceProfile({ headers, params: { profileId }, payload }),
  });

export const deleteEnvironmentVoiceProfile = (prepared: PreparedConnection, profileId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.deleteVoiceProfile({ params: { profileId } }),
    run: ({ client, headers }) => client.deleteVoiceProfile({ headers, params: { profileId } }),
  });

export const clearEnvironmentVoiceProfiles = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.clearVoiceProfiles(),
    run: ({ client, headers }) => client.clearVoiceProfiles({ headers }),
  });

const prewarmEnvironmentSpeechModel = Effect.fn(
  "clientRuntime.voiceInput.prewarmEnvironmentSpeechModel",
)(function* (prepared: PreparedConnection, canSend: () => boolean) {
  const status = yield* getEnvironmentSpeechStatus(prepared);
  // An exclusive preparation would reject a recording started while the model loads.
  if (!status.supported || !status.supportsConcurrentPreparation) return true;
  if (status.modelUnloadTimeout === "immediately" || status.state === "missing-model") return false;
  yield* request({
    group: "voice",
    prepared,
    canSend,
    method: "POST",
    timeoutMs: 2 * 60_000,
    path: (urls) => urls.prepareModel(),
    run: ({ client, headers }) => client.prepareModel({ headers }),
  });
  return true;
});

const PREWARM_INTERVAL_MS = 2 * 60_000;
const prewarms = new WeakMap<PreparedConnection, { readonly startedAt: number }>();

/** Loads the destination's model before a recording, at most once per interval. Never throws. */
export function prewarmEnvironmentSpeech(
  prepared: PreparedConnection,
  run: (effect: ReturnType<typeof prewarmEnvironmentSpeechModel>) => Promise<unknown>,
  canSend: () => boolean,
) {
  if (!canSend()) return;
  const startedAt = performance.now();
  const previous = prewarms.get(prepared);
  if (previous && startedAt - previous.startedAt < PREWARM_INTERVAL_MS) return;
  const attempt = { startedAt };
  prewarms.set(prepared, attempt);
  const isCurrent = () => prewarms.get(prepared) === attempt;
  void run(prewarmEnvironmentSpeechModel(prepared, () => isCurrent() && canSend()))
    .then(
      (settled) => settled === true,
      () => false,
    )
    .then((settled) => {
      if (!settled && isCurrent()) prewarms.delete(prepared);
    });
}

export const unloadEnvironmentSpeechModel = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.unloadModel(),
    run: ({ client, headers }) => {
      // A hover still waiting for status or credentials must not undo this unload.
      prewarms.delete(prepared);
      return client.unloadModel({ headers });
    },
  });

export const getSpeechSynthesisModels = (
  prepared: PreparedConnection,
  provider: SpeechSynthesisProvider,
) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.synthesisModels({ params: { provider } }),
    run: ({ client, headers }) => client.synthesisModels({ headers, params: { provider } }),
  });

/** Starts synthesis and resolves, once audio exists, with the URL of its live MP3 stream and its token. */
export const startSpeechSynthesis = (
  prepared: PreparedConnection,
  provider: SpeechSynthesisProvider,
  payload: SpeechSynthesisRequest,
) => {
  let endpoint = prepared.httpBaseUrl;
  return request({
    group: "voice",
    prepared,
    method: "POST",
    timeoutMs: 130_000,
    path: (urls) => {
      endpoint = urls.startSynthesis({ params: { provider } });
      return endpoint;
    },
    run: ({ client, headers }) => client.startSynthesis({ headers, params: { provider }, payload }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isSpeechSynthesisError(error.cause)
        ? error.cause
        : error,
    ),
    Effect.map(({ token }) => {
      const url = new URL(SPEECH_SYNTHESIS_AUDIO_PATH, endpoint);
      url.searchParams.set("token", token);
      return { url: url.toString(), token };
    }),
  );
};

/**
 * Word timings of a started synthesis after the first `after`, and its loudness after the first
 * `levelsAfter` levels when given; the environment holds the request until there are some.
 */
export const getSpeechSynthesisTimings = (
  prepared: PreparedConnection,
  token: string,
  after: number,
  levelsAfter?: number,
) => {
  const payload = levelsAfter === undefined ? { token, after } : { token, after, levelsAfter };
  return request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.synthesisTimings(),
    run: ({ client, headers }) => client.synthesisTimings({ headers, payload }),
  });
};

/** Words for formulas, read by the environment for clients that cannot run Speech Rule Engine. */
export const speakSpeechMath = (
  prepared: PreparedConnection,
  formulas: ReadonlyArray<{ readonly tex: string; readonly display: boolean }>,
  language: string,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.speakMath(),
    run: ({ client, headers }) =>
      client.speakMath({
        headers,
        payload: { formulas: formulas.map(({ tex, display }) => ({ tex, display })), language },
      }),
  });

/** Loads the environment's local model ahead of playback; an empty model is its default. */
export const prepareSpeechSynthesis = (prepared: PreparedConnection, model: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.prepareSynthesisModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.prepareSynthesisModel({ headers, payload: { model } }),
  });

export const downloadSpeechSynthesisModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.downloadSynthesisModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.downloadSynthesisModel({ headers, payload: { modelId } }),
  });

export const cancelSpeechSynthesisModelDownload = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.cancelSynthesisModel(),
    run: ({ client, headers }) => client.cancelSynthesisModel({ headers, payload: { modelId } }),
  });

export const linkSpeechSynthesisModels = (prepared: PreparedConnection, path: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.linkSynthesisModels(),
    // Hashing the model, then fetching the runtime, takes longer than an ordinary request.
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.linkSynthesisModels({ headers, payload: { path } }),
  });

export const removeSpeechSynthesisModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.removeSynthesisModel(),
    run: ({ client, headers }) => client.removeSynthesisModel({ headers, payload: { modelId } }),
  });
