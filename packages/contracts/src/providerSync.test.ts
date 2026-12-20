import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  ProviderRemovalMachineResult,
  ProviderRemovalRequest,
  ProviderSyncGatherInventory,
  ProviderSyncGatherResult,
  ProviderSyncInstancePushRequest,
  ProviderSyncInstancePushResult,
  ProviderSyncPrepareRequest,
} from "./providerSync.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodePushRequest = Schema.decodeUnknownExit(ProviderSyncInstancePushRequest);
const decodeRemovalRequest = Schema.decodeUnknownExit(ProviderRemovalRequest);
const decodeRemovalResult = Schema.decodeUnknownExit(ProviderRemovalMachineResult);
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

describe("provider removal contract", () => {
  it("scopes a removal to one instance through its own payload schema", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.providerCredentialSyncRemove);
    expect(rpc?.payloadSchema).toBe(ProviderRemovalRequest);
    expect(Exit.isSuccess(decodeRemovalRequest({ instanceId: "cursor_work" }))).toBe(true);
    expect(Exit.isFailure(decodeRemovalRequest({ instanceId: "" }))).toBe(true);
    expect(Exit.isFailure(decodeRemovalRequest({}))).toBe(true);
  });

  it("admits a removed or a still-pending machine, never a bare count alone", () => {
    const row = {
      environmentId: "worker",
      label: "worker",
      instanceId: "cursor_work",
      driver: "cursor",
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    expect(Exit.isSuccess(decodeRemovalResult({ ...row, outcome: "removed" }))).toBe(true);
    expect(
      Exit.isSuccess(decodeRemovalResult({ ...row, outcome: "pending", reason: "unreachable" })),
    ).toBe(true);
    expect(Exit.isFailure(decodeRemovalResult({ ...row, outcome: "failed" }))).toBe(true);
    expect(Exit.isFailure(decodeRemovalResult({ ...row, outcome: "removed", label: "" }))).toBe(
      true,
    );
  });
});

describe("provider sync gather compatibility", () => {
  const decodePrepareRequest = Schema.decodeUnknownExit(ProviderSyncPrepareRequest);
  const decodeGatherInventory = Schema.decodeUnknownExit(ProviderSyncGatherInventory);

  it("reads a prepare body from a sender that names no instances", () => {
    // An older sender sends no instance list; the receiver must still answer it.
    expect(Exit.isSuccess(decodePrepareRequest({}))).toBe(true);
    expect(Exit.isSuccess(decodePrepareRequest({ instances: [] }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodePrepareRequest({ instances: [{ instanceId: "cursor_work", driver: "cursor" }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodePrepareRequest({ instances: [{ instanceId: "cursor_work" }] })),
    ).toBe(true);
  });

  it("reads a gather offer with or without an account digest", () => {
    const base = { instanceId: "cursor_work", driver: "cursor", signedInAtMs: 1 };
    expect(Exit.isSuccess(decodeGatherInventory({ instances: [base] }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeGatherInventory({ instances: [{ ...base, accountKey: "a".repeat(64) }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeGatherInventory({ instances: [{ ...base, accountKey: "x" }] })),
    ).toBe(true);
  });

  it("names the row a gather filled with the new reason older readers tolerate", () => {
    const decodeGatherResult = Schema.decodeUnknownExit(ProviderSyncGatherResult);
    expect(
      Exit.isSuccess(
        decodeGatherResult({
          environmentId: "worker",
          label: "worker",
          instanceId: "cursor_work",
          driver: "cursor",
          outcome: "gathered",
          reason: "gathered-from",
        }),
      ),
    ).toBe(true);
    // An older reader sees the reason as a plain string and keeps the row.
    expect(
      Exit.isSuccess(
        decodeGatherResult({
          environmentId: "worker",
          label: "worker",
          outcome: "skipped",
          reason: "needs-update",
        }),
      ),
    ).toBe(true);
  });
});
