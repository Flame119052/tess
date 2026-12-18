import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  emptyTessEntityPortableState,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as TessRuntimeService from "../TessRuntimeService.ts";
import * as TessEntityRuntime from "./TessEntityRuntime.ts";
import { TessEntityService, TessEntityStateProvider } from "./TessEntityService.ts";
import { TessEntityTransport } from "./TessEntityTransport.ts";

it.effect(
  "registers stored peers without HTTP probes and parks device-key exchange until activation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-entity-runtime-test-" });
      const ready = yield* Deferred.make<void>();
      const listCalls = yield* Ref.make(0);
      const resolveCalls = yield* Ref.make<ReadonlyArray<string>>([]);
      const exchanged = yield* Deferred.make<void>();
      const peerIds = [
        EnvironmentId.make("environment-peer-a"),
        EnvironmentId.make("environment-peer-b"),
      ];
      const storedLinks = new Map(
        peerIds.map((id, index) => [
          id,
          {
            environmentId: id,
            label: `Peer ${index + 1}`,
            urls: [`http://127.0.0.1:${19001 + index}`],
            access: "auto" as const,
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1_000_000),
            lastReachedAt: null,
            lastError: null,
          },
        ]),
      );
      const localDescriptor = {
        environmentId: EnvironmentId.make("environment-local"),
        label: "iMac",
        platform: { os: "darwin", arch: "arm64", machine: "desktop" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      } as ExecutionEnvironmentDescriptor;

      const peerLinks = {
        list: Ref.update(listCalls, (count) => count + 1).pipe(Effect.as([])),
        names: Effect.succeed(
          [...storedLinks.values()].map((link) => ({
            environmentId: link.environmentId,
            label: link.label,
          })),
        ),
        get: (environmentId: EnvironmentId) =>
          Effect.succeed(Option.fromNullishOr(storedLinks.get(environmentId))),
        resolve: (environmentId: EnvironmentId) =>
          Ref.updateAndGet(resolveCalls, (seen) => [...seen, environmentId]).pipe(
            Effect.tap((seen) =>
              seen.length >= peerIds.length
                ? Deferred.succeed(exchanged, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.as({
              link: storedLinks.get(environmentId)!,
              url: storedLinks.get(environmentId)!.urls[0]!,
              token: "synthetic-link-token",
              capabilities: { repositoryIdentity: true },
            }),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"];

      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              ok: true,
              device: {
                deviceId: "peer-device",
                algorithm: "ES256",
                publicKey: "synthetic-public-key",
                keyStorage: "software_file",
              },
            }),
          ),
        ),
      );

      const deps = Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir,
        } as unknown as ServerConfig.ServerConfig["Service"]),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getDescriptor: Effect.succeed(localDescriptor),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
        Layer.succeed(DirectEndpoints.DirectEndpoints, {
          resolve: () => Effect.succeed([]),
        } as unknown as DirectEndpoints.DirectEndpoints["Service"]),
        Layer.succeed(PeerLinks.PeerLinks, peerLinks),
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(IdentityVerification.IdentityVerificationService, {
          deviceIdentity: Effect.succeed({
            deviceId: "local-device",
            algorithm: "ES256",
            publicKey: "synthetic-local-key",
            keyStorage: "software_file",
          }),
          enrollPeerDevice: () => Effect.void,
        } as unknown as IdentityVerification.IdentityVerificationService["Service"]),
        Layer.succeed(TessRuntimeService.TessRuntimeService, {
          hasActiveTurn: () => Effect.succeed(false),
        } as unknown as TessRuntimeService.TessRuntimeService["Service"]),
        Layer.succeed(TessEntityStateProvider, {
          capture: Effect.succeed({
            ...emptyTessEntityPortableState,
            revision: 1,
          }),
          changeSignature: Effect.succeed("sig-1"),
          restore: () => Effect.void,
          quiesce: Effect.void,
          activate: Effect.void,
          deactivate: Effect.void,
          exportConnectorSecrets: Effect.succeed([]),
          importConnectorSecrets: () => Effect.void,
          recordOfflineMergeConflict: () => Effect.void,
          listOfflineMergeConflicts: Effect.succeed([]),
          probeMachineSetup: () => Effect.succeed({ state: "ready" }),
          ensureMachineSetup: () => Effect.succeed({ state: "ready" }),
        } as unknown as TessEntityStateProvider["Service"]),
        Layer.succeed(TessEntityTransport, {
          heartbeat: () => Effect.succeed({ receivedAtMs: 1_700_000_000_000, processingMs: 1 }),
          readState: () => Effect.die("unused"),
          writeLease: () => Effect.die("unused"),
          replicateSnapshot: () => Effect.die("unused"),
          startMigration: () => Effect.die("unused"),
          applyOfflineMerge: () => Effect.die("unused"),
        } as unknown as TessEntityTransport["Service"]),
        Layer.succeed(ServerActivation, Deferred.await(ready)),
        NodeServices.layer,
      );

      const layer = TessEntityRuntime.layerProduction.pipe(Layer.provide(deps));

      yield* Effect.gen(function* () {
        const entity = yield* TessEntityService;
        const status = yield* entity.getStatus;
        // Must never run live peerLinks.list probes or device-key exchanges before activation.
        expect(yield* Ref.get(listCalls)).toBe(0);
        expect(yield* Ref.get(resolveCalls)).toEqual([]);
        const registeredPeers = status.hosts.filter((host) => host.hostId !== "environment-local");
        expect(registeredPeers.map((host) => host.hostId).toSorted()).toEqual(peerIds.toSorted());
        expect(registeredPeers.every((host) => host.reachable === false)).toBe(true);

        // Once activation completes, peer key exchanges run in the background.
        yield* Deferred.succeed(ready, undefined);
        yield* Deferred.await(exchanged);
        expect((yield* Ref.get(resolveCalls)).toSorted()).toEqual(peerIds.toSorted());
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
