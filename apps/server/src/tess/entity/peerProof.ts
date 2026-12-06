import type { TessEntitySecretHandoffPrepareResponse } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";

const freshnessMs = 30_000;

export const secretHandoffPreparePayload = (
  response: TessEntitySecretHandoffPrepareResponse,
  sender: string,
  receiver: string,
) =>
  JSON.stringify([
    "tess-entity-secret-handoff-v1",
    response.handoffId,
    response.publicKey.kty,
    response.publicKey.crv,
    response.publicKey.x,
    sender,
    receiver,
  ]);

const entityPeerPayload = (
  path: string,
  sender: string,
  receiver: string,
  sentAt: string,
  body: string,
) => JSON.stringify(["tess-entity-peer-v1", path, sender, receiver, sentAt, body]);

export const signEntityPeerRequest = Effect.fn("TessEntity.signPeerRequest")(function* (
  path: string,
  receiver: string,
  body: string,
) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const identity = yield* IdentityVerification.IdentityVerificationService;
  const sender = yield* environment.getEnvironmentId;
  const sentAt = String(yield* Clock.currentTimeMillis);
  const proof = yield* identity.signDevicePayload(
    entityPeerPayload(path, sender, receiver, sentAt, body),
  );
  return {
    "x-tess-peer-environment": sender,
    "x-tess-peer-device": proof.deviceId,
    "x-tess-peer-created": sentAt,
    "x-tess-peer-signature": proof.signature,
  };
});

export const verifyEntityPeerRequest = Effect.fn("TessEntity.verifyPeerRequest")(function* (
  path: string,
  body: string,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const identity = yield* IdentityVerification.IdentityVerificationService;
  const sender = request.headers["x-tess-peer-environment"];
  const deviceId = request.headers["x-tess-peer-device"];
  const sentAt = request.headers["x-tess-peer-created"];
  const signature = request.headers["x-tess-peer-signature"];
  if (!sender || !deviceId || !sentAt || !signature || signature.length > 512) return Option.none();
  const now = yield* Clock.currentTimeMillis;
  if (!/^\d+$/u.test(sentAt) || Math.abs(now - Number(sentAt)) > freshnessMs) return Option.none();
  const [receiver, enrolled] = yield* Effect.all([
    environment.getEnvironmentId,
    identity.enrolledDevices,
  ]);
  const device = enrolled.find(
    (candidate) => candidate.environmentId === sender && candidate.deviceId === deviceId,
  );
  if (
    !device ||
    !IdentityVerification.verifyDevicePayloadSignature({
      payload: entityPeerPayload(path, sender, receiver, sentAt, body),
      signature,
      deviceId,
      publicKey: device.publicKey,
    })
  )
    return Option.none();
  return Option.some(sender);
});
