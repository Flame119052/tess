import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ProviderSyncInstancePushRequest, ProviderSyncInstancePushResult } from "./providerSync.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodePushRequest = Schema.decodeUnknownExit(ProviderSyncInstancePushRequest);
const decodePushResult = Schema.decodeUnknownExit(ProviderSyncInstancePushResult);

const request = {
  targetEnvironmentId: "worker",
  instanceId: "cursor_work",
  driver: "cursor",
} as const;

describe("provider sync direct push contract", () => {
  it("pins a distinct exact push method on the RPC group", () => {
    expect(WS_METHODS.providerCredentialSyncPushToLinkedMachine).toBe(
      "providerCredentialSync.pushToLinkedMachine",
    );
    const rpc = WsRpcGroup.requests.get(WS_METHODS.providerCredentialSyncPushToLinkedMachine);
    expect(rpc?.payloadSchema).toBe(ProviderSyncInstancePushRequest);
    expect(rpc?.successSchema).toBe(ProviderSyncInstancePushResult);
  });

  it("requires the exact destination, instance, and driver", () => {
    expect(Exit.isSuccess(decodePushRequest(request))).toBe(true);
    expect(
      Exit.isFailure(decodePushRequest({ instanceId: request.instanceId, driver: request.driver })),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodePushRequest({
          targetEnvironmentId: request.targetEnvironmentId,
          driver: request.driver,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodePushRequest({
          targetEnvironmentId: request.targetEnvironmentId,
          instanceId: request.instanceId,
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodePushRequest({ ...request, driver: "1cursor" }))).toBe(true);
    expect(Exit.isFailure(decodePushRequest({ ...request, targetEnvironmentId: "" }))).toBe(true);
  });

  it("admits only explicit delivery outcomes", () => {
    for (const outcome of ["completed", "denied", "unavailable"] as const) {
      expect(Exit.isSuccess(decodePushResult({ outcome }))).toBe(true);
    }
    expect(Exit.isFailure(decodePushResult({ outcome: "sent" }))).toBe(true);
  });

  it("requires provider management authority", () => {
    expect(
      clientRpcRequiredScopes(WS_METHODS.providerCredentialSyncPushToLinkedMachine, request),
    ).toEqual([AuthProvidersManageScope]);
  });
});
