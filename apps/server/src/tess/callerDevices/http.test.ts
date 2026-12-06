import { describe, expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  TESS_CALLER_DEVICES_GRANT_PATH,
  TESS_CALLER_DEVICES_PATH,
  TESS_CALLER_DEVICES_PEER_EXECUTE_PATH,
  type TessCallerDeviceRemoteRequest,
  type TessCallerDeviceState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as TessToolRegistry from "../TessToolRegistry.ts";
import * as TessCallerDevicesHttp from "./http.ts";
import * as TessCallerDeviceGrants from "./TessCallerDeviceGrants.ts";

interface Caller {
  /** The owner's session on this machine, or null when the token is not an owner session. */
  readonly owner: { readonly scopes: ReadonlyArray<AuthEnvironmentScope> } | null;
  /** The MCP session the bearer token resolves to, or null when it is none. */
  readonly mcp: { readonly peerLink: boolean; readonly access: AuthMcpClientAccess } | null;
}

const emptyState: TessCallerDeviceState = {
  localDevice: {
    microphone: false,
    camera: false,
    touchId: false,
    platformPasskey: false,
    hardwarePasskey: false,
  },
  grants: [],
  activeUses: [],
  recentAudit: [],
};

const remoteRequest: TessCallerDeviceRemoteRequest = {
  executionId: "exec-1",
  sessionId: "session-1",
  operation: "screen_observe",
  action: "screen_capture",
  inputJson: "{}",
  timeoutMs: 60_000,
  createdAt: "1970-01-01T00:00:00.000Z",
  hostEnvironmentId: "env-vps",
  targetEnvironmentId: "env-imac",
  hostLabel: "Tess VPS",
  hostSignature: { deviceId: "host-device", publicKey: "host-key", signature: "sig" },
};

const invalid = () => new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic: "test" });

const makeServer = Effect.fn("test.makeCallerDevicesServer")(function* () {
  const caller = yield* Ref.make<Caller>({ owner: null, mcp: null });
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const record = (name: string) => Ref.update(calls, (seen) => [...seen, name]);
  const services = yield* Layer.build(
    HttpRouter.serve(TessCallerDevicesHttp.layer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        Layer.mock(TessCallerDeviceGrants.TessCallerDeviceGrants)({
          state: Effect.succeed(emptyState),
          grant: () => record("grant").pipe(Effect.as(emptyState)),
          events: Stream.empty,
          execute: (request) =>
            record("execute").pipe(Effect.as({ executionId: request.executionId, ok: true })),
        }),
      ),
      Layer.provide(TessToolRegistry.layerWithTools([])),
      Layer.provide(Layer.mock(IdentityVerification.IdentityVerificationService)({})),
      Layer.provide(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: () =>
            Ref.get(caller).pipe(
              Effect.flatMap(({ owner }) =>
                owner === null
                  ? Effect.fail(invalid())
                  : Effect.succeed({
                      sessionId: "owner-session",
                      subject: "owner",
                      method: "browser-session-cookie",
                      scopes: owner.scopes,
                    } as unknown as EnvironmentAuth.AuthenticatedSession),
              ),
            ),
          authenticateMcpClient: () =>
            Ref.get(caller).pipe(
              Effect.flatMap(({ mcp }) =>
                mcp === null
                  ? Effect.fail(invalid())
                  : Effect.succeed({
                      sessionId: "mcp-session",
                      label: "peer",
                      ...mcp,
                    } as unknown as EnvironmentAuth.McpClientSession),
              ),
            ),
        }),
      ),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const client = Context.get(services, HttpClient.HttpClient);
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.map((response) => response.status));
  return { caller, calls, send };
});

describe("caller-device routes", () => {
  it.effect("keep grants and state for this machine's owner, never a linked host", () =>
    Effect.gen(function* () {
      const { caller, calls, send } = yield* makeServer();
      const grantRequest = HttpClientRequest.post(TESS_CALLER_DEVICES_GRANT_PATH).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          hostEnvironmentId: "env-vps",
          operations: ["screen_observe"],
        }),
      );

      // A peer-link token is an MCP session, which owner authentication rejects.
      yield* Ref.set(caller, { owner: null, mcp: { peerLink: true, access: "full-access" } });
      expect(yield* send(grantRequest)).toBe(401);
      expect(yield* send(HttpClientRequest.get(TESS_CALLER_DEVICES_PATH))).toBe(401);

      yield* Ref.set(caller, { owner: { scopes: [] }, mcp: null });
      expect(yield* send(grantRequest)).toBe(403);

      yield* Ref.set(caller, {
        owner: { scopes: [AuthOrchestrationOperateScope, AuthAccessWriteScope] },
        mcp: null,
      });
      expect(yield* send(grantRequest)).toBe(200);
      expect(yield* Ref.get(calls)).toEqual(["grant"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("run a device only for a linked peer that may act", () =>
    Effect.gen(function* () {
      const { caller, calls, send } = yield* makeServer();
      const execute = HttpClientRequest.post(TESS_CALLER_DEVICES_PEER_EXECUTE_PATH).pipe(
        HttpClientRequest.bodyJsonUnsafe(remoteRequest),
      );

      yield* Ref.set(caller, { owner: null, mcp: null });
      expect(yield* send(execute)).toBe(401);

      // An MCP client that is not another T3 environment's peer link.
      yield* Ref.set(caller, { owner: null, mcp: { peerLink: false, access: "full-access" } });
      expect(yield* send(execute)).toBe(403);

      yield* Ref.set(caller, { owner: null, mcp: { peerLink: true, access: "read-only" } });
      expect(yield* send(execute)).toBe(403);
      expect(yield* Ref.get(calls)).toEqual([]);

      yield* Ref.set(caller, { owner: null, mcp: { peerLink: true, access: "full-access" } });
      const malformed = HttpClientRequest.post(TESS_CALLER_DEVICES_PEER_EXECUTE_PATH).pipe(
        HttpClientRequest.bodyJsonUnsafe({ operation: "screen_observe" }),
      );
      expect(yield* send(malformed)).toBe(400);
      expect(yield* send(execute)).toBe(200);
      expect(yield* Ref.get(calls)).toEqual(["execute"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
