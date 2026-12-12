import { EnvironmentId, type TessEntityHost } from "@t3tools/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build a real fixture P-256 device key.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Transport from "./TessEntityTransport.ts";

const peerEnvironmentId = EnvironmentId.make("peer-environment");
const target: TessEntityHost = {
  hostId: "peer",
  environmentId: peerEnvironmentId,
  label: "Peer",
  kind: "other",
  urls: ["https://peer.example.test"],
  reachable: true,
  lastSeenAt: null,
  stateVersion: 0,
  capabilities: {
    microphone: false,
    camera: false,
    screen: false,
    touchId: false,
    localModels: false,
    foregroundComputerControl: false,
    backgroundWorkspace: true,
    visibleBrowser: false,
    headlessBrowser: false,
    workers: false,
  },
};

it.effect("rejects a secret handoff prepared with an unverified receiver key", () =>
  Effect.gen(function* () {
    const date = DateTime.makeUnsafe(0);
    const key = NodeCrypto.createECDH("prime256v1").generateKeys();
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            handoffId: "handoff",
            publicKey: { kty: "OKP", crv: "X25519", x: "test-public-exchange-key" },
            signature: "invalid-fixture-signature",
          }),
        ),
      ),
    );
    const dependencies = Layer.mergeAll(
      Layer.succeed(HttpClient.HttpClient, http),
      Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.succeed({
            url: target.urls[0]!,
            token: "fixture",
            capabilities: { repositoryIdentity: false },
            link: {
              environmentId: peerEnvironmentId,
              access: "full-access",
              label: "Peer",
              urls: target.urls,
              linkedAt: date,
              expiresAt: date,
              lastReachedAt: date,
              lastError: null,
            },
          }),
      }),
      Layer.mock(IdentityVerification.IdentityVerificationService)({
        signDevicePayload: () =>
          Effect.succeed({
            deviceId: "local-device",
            publicKey: "local-key",
            signature: "test-signature",
          }),
        enrolledDevices: Effect.succeed([
          {
            deviceId: NodeCrypto.createHash("sha256").update(key).digest("base64url"),
            environmentId: peerEnvironmentId,
            publicKey: key.toString("base64url"),
            label: "Peer",
            algorithm: "ES256",
            keyStorage: "software_file",
            source: "pairing",
            enrolledAt: "1970-01-01T00:00:00.000Z",
            operations: [],
          },
        ]),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("calling-environment")),
      }),
    );
    const result = yield* Effect.gen(function* () {
      const transport = yield* Transport.TessEntityTransport;
      return yield* transport.prepareSecretHandoff(target).pipe(Effect.result);
    }).pipe(Effect.provide(Transport.layerHttp.pipe(Layer.provide(dependencies))));
    expect(result._tag).toBe("Failure");
  }),
);
