import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientResponse } from "effect/http";

import { exchangeLinkedDeviceKey } from "./peerDeviceExchange.ts";

const environmentId = EnvironmentId.make("environment-peer");
const resolvedLink = {
  link: {
    environmentId,
    label: "Peer",
    urls: ["http://127.0.0.1:9"],
    access: "auto" as const,
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(1),
    lastReachedAt: null,
    lastError: null,
  },
  url: "http://127.0.0.1:9",
  token: "link-token",
  capabilities: { repositoryIdentity: true },
};
const descriptor = {
  environmentId: EnvironmentId.make("environment-here"),
  label: "Here",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
} as ExecutionEnvironmentDescriptor;

it.effect("enrolls the device key a linked machine reports, then offers ours", () =>
  Effect.gen(function* () {
    const enrolled = yield* Ref.make<string | null>(null);
    const paths = yield* Ref.make<ReadonlyArray<string>>([]);
    const device = {
      deviceId: "peer-device",
      algorithm: "ES256" as const,
      publicKey: "peer-key",
      keyStorage: "software_file" as const,
    };
    const http = HttpClient.make((request) =>
      Ref.update(paths, (seen) => [...seen, new URL(request.url).pathname]).pipe(
        Effect.as(
          HttpClientResponse.fromWeb(
            request,
            new URL(request.url).pathname.endsWith("/device-identity")
              ? Response.json({
                  environmentId,
                  label: "Peer",
                  device,
                  operations: [],
                })
              : Response.json({ ok: true }),
          ),
        ),
      ),
    );
    const exchanged = yield* exchangeLinkedDeviceKey({
      environmentId,
      http,
      links: {
        requireRelink: () => Effect.void,
        resolve: () => Effect.succeed(resolvedLink),
      },
      identity: {
        enrollDevice: (input) =>
          Ref.set(enrolled, input.deviceId).pipe(
            Effect.as({
              deviceId: input.deviceId,
              environmentId: input.environmentId,
              label: input.label,
              publicKey: input.publicKey,
              keyStorage: input.keyStorage,
              source: input.source,
              operations: input.operations,
              enrolledAt: "1970-01-01T00:00:00.000Z",
            } as never),
          ),
        deviceIdentity: Effect.succeed({
          deviceId: "local-device",
          algorithm: "ES256",
          publicKey: "local-key",
          keyStorage: "software_file",
        }),
      },
      environment: { getDescriptor: Effect.succeed(descriptor) },
    });
    expect(exchanged).toBe(true);
    expect(yield* Ref.get(enrolled)).toBe("peer-device");
    expect(yield* Ref.get(paths)).toEqual([
      "/api/tess/entity/peer/device-identity",
      "/api/tess/entity/peer/enroll-device",
    ]);
  }),
);

const exchangeAgainst = (enrollReply: Response, identityReply?: Response) =>
  Effect.gen(function* () {
    const relinked = yield* Ref.make<ReadonlyArray<string>>([]);
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new URL(request.url).pathname.endsWith("/device-identity")
            ? (identityReply ??
                Response.json({
                  environmentId,
                  label: "Peer",
                  device: {
                    deviceId: "peer-device",
                    algorithm: "ES256",
                    publicKey: "peer-key",
                    keyStorage: "software_file",
                  },
                  operations: [],
                }))
            : enrollReply,
        ),
      ),
    );
    const exchanged = yield* exchangeLinkedDeviceKey({
      environmentId,
      http,
      links: {
        requireRelink: (id) => Ref.update(relinked, (seen) => [...seen, id]),
        resolve: () => Effect.succeed(resolvedLink),
      },
      identity: {
        enrollDevice: () => Effect.succeed({} as never),
        deviceIdentity: Effect.succeed({
          deviceId: "local-device",
          algorithm: "ES256",
          publicKey: "local-key",
          keyStorage: "software_file",
        }),
      },
      environment: { getDescriptor: Effect.succeed(descriptor) },
    });
    return { exchanged, relinked: yield* Ref.get(relinked) };
  });

it.effect("asks for the link to be made again when the peer says its token is too old", () =>
  Effect.gen(function* () {
    const result = yield* exchangeAgainst(
      Response.json({ error: "relink_required" }, { status: 403 }),
    );
    expect(result).toEqual({ exchanged: false, relinked: [environmentId] });
  }),
);

it.effect("asks for the link to be made again when the peer rejects the link token", () =>
  Effect.gen(function* () {
    const enrolled = yield* exchangeAgainst(
      Response.json({ error: "invalid_mcp_credential" }, { status: 401 }),
    );
    expect(enrolled).toEqual({ exchanged: false, relinked: [environmentId] });

    const identified = yield* exchangeAgainst(
      Response.json({ ok: true }),
      Response.json({ error: "invalid_mcp_credential" }, { status: 401 }),
    );
    expect(identified).toEqual({ exchanged: false, relinked: [environmentId] });
  }),
);

it.effect("keeps the link when the peer refuses for any other reason", () =>
  Effect.gen(function* () {
    const result = yield* exchangeAgainst(
      Response.json({ error: "peer_environment_mismatch" }, { status: 403 }),
    );
    expect(result).toEqual({ exchanged: false, relinked: [] });
  }),
);
