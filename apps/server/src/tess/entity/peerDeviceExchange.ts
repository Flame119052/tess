import {
  TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH,
  TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
  TessEntityPeerDeviceIdentityResponse,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TessEntityPeerDeviceIdentityResponse),
);

const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const postJson = Effect.fn("TessEntity.postPeerJson")(function* (
  http: HttpClient.HttpClient,
  url: string,
  token: string,
  path: string,
  body: unknown,
) {
  const encoded = yield* encodeJson(body);
  const response = yield* http.execute(
    HttpClientRequest.post(`${url.replace(/\/$/, "")}${path}`).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/json",
        authorization: `Bearer ${token}`,
      }),
      HttpClientRequest.setBody(HttpBody.text(encoded, "application/json")),
    ),
  );
  const text = yield* response.text;
  return { status: response.status, text };
});

/**
 * Learns a linked machine's device key, and offers this machine's key back.
 * Heartbeats are signed with that key. A link made before the exchange, or
 * while Linked environments was off, otherwise answers and is stored as unreachable.
 */
export const exchangeLinkedDeviceKey = Effect.fn("TessEntity.exchangeLinkedDeviceKey")(
  function* (input: {
    readonly environmentId: EnvironmentId;
    readonly links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "requireRelink">;
    readonly http: HttpClient.HttpClient;
    readonly identity: Pick<
      IdentityVerification.IdentityVerificationService["Service"],
      "enrollDevice" | "deviceIdentity"
    >;
    readonly environment: Pick<ServerEnvironment.ServerEnvironment["Service"], "getDescriptor">;
  }) {
    const resolved = yield* input.links.resolve(input.environmentId);
    const identityResponse = yield* postJson(
      input.http,
      resolved.url,
      resolved.token,
      TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH,
      {},
    );
    if (identityResponse.status === 401) {
      yield* input.links.requireRelink(input.environmentId, {
        expectedLinkedAt: resolved.link.linkedAt,
      });
      return false;
    }
    if (identityResponse.status !== 200) return false;
    const theirs = yield* decodeIdentity(identityResponse.text);
    if (theirs.environmentId !== input.environmentId) return false;
    yield* input.identity.enrollDevice(
      {
        deviceId: theirs.device.deviceId,
        publicKey: theirs.device.publicKey,
        keyStorage: theirs.device.keyStorage,
        environmentId: theirs.environmentId,
        label: theirs.label,
        source: "pairing",
        operations: theirs.operations,
      },
      { allowKeyReplacement: true },
    );
    const [mine, descriptor] = yield* Effect.all([
      input.identity.deviceIdentity,
      input.environment.getDescriptor,
    ]);
    const pushed = yield* postJson(
      input.http,
      resolved.url,
      resolved.token,
      TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
      {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        device: mine,
        operations: [],
      },
    ).pipe(Effect.option);
    if (Option.isNone(pushed)) return false;
    if (pushed.value.status === 401) {
      yield* input.links.requireRelink(input.environmentId, {
        expectedLinkedAt: resolved.link.linkedAt,
      });
      return false;
    }
    if (pushed.value.status === 403) {
      const refused = yield* decodeRefusal(pushed.value.text).pipe(Effect.option);
      if (Option.isSome(refused) && refused.value.error === "relink_required") {
        yield* input.links.requireRelink(input.environmentId, {
          expectedLinkedAt: resolved.link.linkedAt,
        });
      }
    }
    return pushed.value.status === 200;
  },
);
