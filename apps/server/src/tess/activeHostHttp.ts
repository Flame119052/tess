import {
  ClientServerSettingsPatch,
  EnvironmentId,
  ServerSettings as ServerSettingsSchema,
  EnvironmentTtsModelRequest,
  EnvironmentTtsSettingsUpdateRequest,
  EnvironmentTtsSynthesizeRequest,
  isTessFollowsServerSettingKey,
  mcpClientScopes,
  requiredScopesForServerSettingsPatch,
  TESS_ENTITY_ACTIVE_HOST_PROXY_PATH,
  TessEntityActiveHostProxyRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import { verifyEntityPeerRequest } from "./entity/peerProof.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TtsService from "../speech/TtsService.ts";
import * as VoiceMemoryCoordinator from "../speech/VoiceMemoryCoordinator.ts";
import * as TessEntityServiceModule from "./entity/TessEntityService.ts";
import { TessSettingsReplay } from "./TessSettingsOutbox.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const MAX_PROXY_BODY_BYTES = 1024 * 1024;

const decodeProxyRequest = Schema.decodeEffect(
  Schema.fromJsonString(TessEntityActiveHostProxyRequest),
);
const encodeSettings = Schema.encodeEffect(ServerSettingsSchema);
const decodeSettingsPatch = Schema.decodeUnknownEffect(ClientServerSettingsPatch);
const decodeSettingsReplay = Schema.decodeUnknownEffect(TessSettingsReplay);
const decodeTtsModelRequest = Schema.decodeUnknownEffect(EnvironmentTtsModelRequest);
const decodeTtsSettings = Schema.decodeUnknownEffect(EnvironmentTtsSettingsUpdateRequest);
const decodeTtsSynthesize = Schema.decodeUnknownEffect(EnvironmentTtsSynthesizeRequest);

const refusal = (status: number, error: string, message?: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, ...(message === undefined ? {} : { message }) },
    { status, headers: NO_STORE },
  );

const admitPeerFullAccess = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const peer = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(peer)) return refusal(401, "unauthorized");
  if (!peer.value.peerLink) return refusal(403, "peer_link_required");
  if (peer.value.access !== "full-access") return refusal(403, "full_access_required");
  return peer.value;
});

const readJson = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_PROXY_BODY_BYTES) return undefined;
  return yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_PROXY_BODY_BYTES)),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
});

const decodePayload = <A>(
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
  payload: unknown,
) => decode(payload).pipe(Effect.option, Effect.map(Option.getOrUndefined));

/**
 * Active-host execution surface for Tess-owned operations. Standbys call this over their existing
 * authenticated peer link; browsers keep using the one environment connection they already have.
 */
const route = (context: Context.Context<ActiveHostRouteServices>) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_ACTIVE_HOST_PROXY_PATH,
    Effect.gen(function* () {
      const peer = yield* admitPeerFullAccess;
      if (!("access" in peer)) return peer;
      const json = yield* readJson;
      if (json === undefined) return refusal(400, "invalid_request");
      const sender = yield* verifyEntityPeerRequest(TESS_ENTITY_ACTIVE_HOST_PROXY_PATH, json);
      if (Option.isNone(sender)) return refusal(403, "peer_signature_required");
      const body = yield* decodeProxyRequest(json).pipe(
        Effect.option,
        Effect.map(Option.getOrUndefined),
      );
      if (body === undefined) return refusal(400, "invalid_request");

      const entity = yield* TessEntityServiceModule.TessEntityService;
      const status = yield* entity.getStatus;
      const member = status.hosts.find((host) => host.environmentId === sender.value);
      if (!member || !status.membership?.voters.includes(member.hostId)) {
        return refusal(403, "peer_member_required");
      }
      if (status.activeHostId !== status.localHostId) {
        return refusal(409, "not_active_host", "This Tess operation must run on her active host.");
      }

      const settings = yield* ServerSettings.ServerSettingsService;
      const tts = yield* TtsService.TtsService;
      const voiceMemory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
      const publishSettings = entity
        .publishLocalState({ waitForReplication: true })
        .pipe(Effect.option);
      const modelPayload = () => decodePayload(decodeTtsModelRequest, body.payload);

      switch (body.operation) {
        case "settingsGet": {
          const current = yield* settings.getSettings;
          return HttpServerResponse.jsonUnsafe(
            {
              result: yield* encodeSettings(
                ServerSettings.redactServerSettingsForClient(current, {
                  secretReferences: true,
                  httpUsageLimitSources: true,
                }),
              ),
            },
            { headers: NO_STORE },
          );
        }
        case "settingsReplay":
        case "settingsUpdate": {
          const replay =
            body.operation === "settingsReplay"
              ? yield* decodePayload(decodeSettingsReplay, body.payload)
              : undefined;
          const patch =
            body.operation === "settingsReplay"
              ? replay?.patch
              : yield* decodePayload(decodeSettingsPatch, body.payload);
          if (patch === undefined) return refusal(400, "invalid_request");
          if (Object.keys(patch).some((key) => !isTessFollowsServerSettingKey(key))) {
            return refusal(
              400,
              "invalid_request",
              "This endpoint accepts only settings that follow Tess.",
            );
          }
          const granted = mcpClientScopes(peer.access);
          if (
            requiredScopesForServerSettingsPatch(patch).some(
              (scope) => !granted.some((permission) => permission === scope),
            )
          ) {
            return refusal(403, "scope_required");
          }
          const next =
            replay === undefined
              ? yield* settings.updateSettings(patch)
              : yield* settings.updateSettings(patch, {
                  replay: { source: EnvironmentId.make(sender.value), sequence: replay.sequence },
                });
          return HttpServerResponse.jsonUnsafe(
            {
              result: yield* encodeSettings(
                ServerSettings.redactServerSettingsForClient(next, {
                  secretReferences: true,
                  httpUsageLimitSources: true,
                }),
              ),
            },
            { headers: NO_STORE },
          );
        }
        case "ttsStatus": {
          const result = yield* tts.status;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsModels": {
          const result = yield* tts.models;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsDownloadModel": {
          const payload = yield* modelPayload();
          if (payload === undefined) return refusal(400, "invalid_request");
          const result = yield* tts.downloadModel(payload.modelId);
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsSelectModel": {
          const payload = yield* modelPayload();
          if (payload === undefined) return refusal(400, "invalid_request");
          const result = yield* tts.selectModel(payload.modelId);
          yield* publishSettings;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsCancelModelDownload": {
          const payload = yield* modelPayload();
          if (payload === undefined) return refusal(400, "invalid_request");
          const result = yield* tts.cancelDownload(payload.modelId);
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsRemoveModel": {
          const payload = yield* modelPayload();
          if (payload === undefined) return refusal(400, "invalid_request");
          const result = yield* tts.removeModel(payload.modelId);
          yield* publishSettings;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsUpdateSettings": {
          const payload = yield* decodePayload(decodeTtsSettings, body.payload);
          if (payload === undefined) return refusal(400, "invalid_request");
          const result = yield* tts.updateSettings(payload);
          yield* publishSettings;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsUnload": {
          const result = yield* voiceMemory.unloadAll;
          return HttpServerResponse.jsonUnsafe({ result }, { headers: NO_STORE });
        }
        case "ttsSynthesize": {
          const payload = yield* decodePayload(decodeTtsSynthesize, body.payload);
          if (payload === undefined) return refusal(400, "invalid_request");
          const audio = yield* tts.synthesize(payload);
          return HttpServerResponse.jsonUnsafe(
            { result: { audioBase64: Buffer.from(audio).toString("base64") } },
            { headers: NO_STORE },
          );
        }
      }
    }).pipe(
      Effect.catchTags({
        SchemaError: (error) =>
          Effect.succeed(refusal(500, "settings_update_failed", error.message)),
        ServerSettingsError: (error) =>
          Effect.succeed(refusal(500, "settings_update_failed", error.message)),
        TessEntityError: (error) => Effect.succeed(refusal(500, "entity_error", error.message)),
        TtsBusyError: () => Effect.succeed(refusal(409, "speech_busy", "Tess voice is busy.")),
        TtsDownloadCancelledError: () =>
          Effect.succeed(refusal(409, "speech_busy", "Tess voice download was cancelled.")),
        TtsModelNotFoundError: () =>
          Effect.succeed(refusal(400, "invalid_command", "Tess voice model was not found.")),
        TtsOperationError: (error) =>
          Effect.succeed(refusal(500, "tts_operation_failed", error.message)),
      }),
      Effect.provide(context),
    ),
  );

type ActiveHostRouteServices =
  | ServerEnvironment.ServerEnvironment
  | IdentityVerification.IdentityVerificationService
  | EnvironmentAuth.EnvironmentAuth
  | TessEntityServiceModule.TessEntityService
  | ServerSettings.ServerSettingsService
  | TtsService.TtsService
  | VoiceMemoryCoordinator.VoiceMemoryCoordinator;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const context = yield* Effect.context<ActiveHostRouteServices>();
    return route(context);
  }),
);
