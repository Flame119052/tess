import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("never selects or attempts relay routes when RelayConnectivity is disabled", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-tailscale");
      const tailscaleTarget = new BearerConnectionTarget({
        environmentId,
        label: "Krish's iMac",
        connectionId: "tailscale-1",
      });
      const tailscaleProfile = new BearerConnectionProfile({
        connectionId: "tailscale-1",
        environmentId,
        label: "Krish's iMac",
        httpBaseUrl: "https://imac.example.ts.net/",
        wsBaseUrl: "wss://imac.example.ts.net/",
        network: "tailscale",
      });
      const learnedConnectTarget = new BearerConnectionTarget({
        environmentId,
        label: "Krish's iMac",
        connectionId: `learned:${environmentId}:https://imac-lan.example.test`,
      });
      const learnedConnectProfile = new BearerConnectionProfile({
        connectionId: learnedConnectTarget.connectionId,
        environmentId,
        label: "Krish's iMac",
        httpBaseUrl: "https://imac-lan.example.test/",
        wsBaseUrl: "wss://imac-lan.example.test/",
        learned: true,
        authorization: "t3-connect",
      });
      const relayTarget = new RelayConnectionTarget({
        environmentId,
        label: "Krish's iMac",
      });
      const entry: ConnectionCatalogEntry = {
        target: relayTarget,
        profile: Option.none(),
        enabled: true,
        alternateRoutes: [
          { target: learnedConnectTarget, profile: Option.some(learnedConnectProfile) },
          { target: tailscaleTarget, profile: Option.some(tailscaleProfile) },
        ],
      };

      const preparedTargets: Array<string> = [];
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ClientCapabilities.RelayConnectivity, { enabled: false }),
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (candidate) =>
                Effect.sync(() => {
                  preparedTargets.push(candidate.target._tag);
                  return {
                    environmentId: candidate.target.environmentId,
                    label: candidate.target.label,
                    httpBaseUrl: "https://imac.example.ts.net/",
                    socketUrl: "wss://imac.example.ts.net/ws",
                    httpAuthorization: null,
                    target: candidate.target,
                  } satisfies PreparedConnection;
                }),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
              rememberCheckedDescriptor: () => Effect.void,
            }),
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver.connect(entry, () => Effect.void).pipe(Effect.scoped, Effect.flip);
      const relayPreflight = yield* driver.preflight(entry, {
        target: relayTarget,
        profile: Option.none(),
      });

      expect(preparedTargets).toEqual(["BearerConnectionTarget"]);
      expect(relayPreflight).toBe("silent");
    }),
  );
});
