import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthAccessReadScope, AuthAccessWriteScope, AuthTerminalOperateScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import {
  SandboxBox,
  SandboxManagedLink,
  SandboxOperationError,
  SandboxesAdoptInput,
  SandboxesAdoptResult,
  SandboxesForgetInput,
  SandboxesForgetResult,
  SandboxesListInput,
  SandboxesListResult,
  SandboxesProvisionInput,
  SandboxesProvisionResult,
  SandboxesRemoveInput,
  SandboxesRemoveResult,
} from "./sandbox.ts";

const box = {
  provider: "instabox",
  accountId: "4207",
  boxId: "box-1",
  name: "alpha",
  state: "running",
} as const;

const decodeBox = Schema.decodeUnknownExit(SandboxBox);
const decodeListInput = Schema.decodeUnknownExit(SandboxesListInput);
const decodeListResult = Schema.decodeUnknownExit(SandboxesListResult);
const decodeProvisionInput = Schema.decodeUnknownExit(SandboxesProvisionInput);
const decodeProvisionResult = Schema.decodeUnknownExit(SandboxesProvisionResult);
const decodeRemoveInput = Schema.decodeUnknownExit(SandboxesRemoveInput);
const decodeRemoveResult = Schema.decodeUnknownExit(SandboxesRemoveResult);
const decodeManagedLink = Schema.decodeUnknownExit(SandboxManagedLink);
const decodeAdoptInput = Schema.decodeUnknownExit(SandboxesAdoptInput);
const decodeAdoptResult = Schema.decodeUnknownExit(SandboxesAdoptResult);
const decodeForgetInput = Schema.decodeUnknownExit(SandboxesForgetInput);
const decodeForgetResult = Schema.decodeUnknownExit(SandboxesForgetResult);

const managedLink = {
  provider: "instabox",
  accountId: "4207",
  boxId: "box-1",
  environmentId: "home-env",
  targetEnvironmentId: "box-env",
  origin: "attached",
  state: "active",
  revision: 2,
  lastSeenAt: "2026-12-12T00:00:00.000Z",
} as const;

describe("sandbox contracts", () => {
  it("keys the operations by their pinned method names", () => {
    expect(WS_METHODS.sandboxesList).toBe("sandboxes.list");
    expect(WS_METHODS.sandboxesProvision).toBe("sandboxes.provision");
    expect(WS_METHODS.sandboxesRemove).toBe("sandboxes.remove");
    expect(WS_METHODS.sandboxesAdopt).toBe("sandboxes.adopt");
    expect(WS_METHODS.sandboxesForgetManaged).toBe("sandboxes.forgetManaged");
    for (const method of [
      WS_METHODS.sandboxesList,
      WS_METHODS.sandboxesProvision,
      WS_METHODS.sandboxesRemove,
      WS_METHODS.sandboxesAdopt,
      WS_METHODS.sandboxesForgetManaged,
    ]) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });

  it("decodes managed links and the adopt and forget payloads", () => {
    expect(Exit.isSuccess(decodeManagedLink(managedLink))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeManagedLink({
          provider: "instabox",
          accountId: "4207",
          boxId: "box-1",
          environmentId: "home-env",
          origin: "created",
          state: "forgotten",
          revision: 3,
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeManagedLink({ ...managedLink, origin: "guessed" }))).toBe(true);
    expect(Exit.isFailure(decodeManagedLink({ ...managedLink, boxId: "" }))).toBe(true);

    // Older list payloads without links still decode.
    expect(Exit.isSuccess(decodeListResult({ boxes: [box] }))).toBe(true);
    expect(Exit.isSuccess(decodeListResult({ boxes: [box], links: [managedLink] }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeManagedLink({
          ...managedLink,
          access: "full-access",
          providerLoginSync: true,
        }),
      ),
    ).toBe(true);

    const adopt = { accountId: "4207", boxId: "box-1", connect: true };
    expect(Exit.isSuccess(decodeAdoptInput(adopt))).toBe(true);
    expect(Exit.isSuccess(decodeAdoptResult({ link: managedLink }))).toBe(true);
    expect(Exit.isSuccess(decodeAdoptInput({ ...adopt, access: "full-access" }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeAdoptInput({
          ...adopt,
          access: "full-access",
          shareProviderLogins: true,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decodeAdoptInput({ ...adopt, access: "auto", shareProviderLogins: false })),
    ).toBe(true);
    for (const access of [
      undefined,
      "read-only",
      "approval-required",
      "auto-accept-edits",
      "auto",
    ] as const) {
      expect(
        Exit.isFailure(
          decodeAdoptInput({
            ...adopt,
            ...(access === undefined ? {} : { access }),
            shareProviderLogins: true,
          }),
        ),
      ).toBe(true);
    }
    expect(Exit.isSuccess(decodeAdoptInput({ ...adopt, shareProviderLogins: false }))).toBe(true);
    expect(Exit.isFailure(decodeAdoptInput({ ...adopt, connect: false }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeAdoptInput({ accountId: "4207", boxId: "box-1", targetEnvironmentId: "other" }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeAdoptInput({ ...adopt, boxId: " " }))).toBe(true);

    const forget = {
      accountId: "4207",
      boxId: "box-1",
      environmentId: "home-env",
      expectedRevision: 2,
    };
    expect(Exit.isSuccess(decodeForgetInput(forget))).toBe(true);
    expect(
      Exit.isFailure(
        decodeForgetInput({ accountId: "4207", boxId: "box-1", environmentId: "home-env" }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decodeForgetResult({ link: { ...managedLink, state: "forgotten" } })),
    ).toBe(true);
    expect(Exit.isFailure(decodeForgetInput({ ...forget, accountId: "" }))).toBe(true);
  });

  it("accepts only the adapter's box shape and states", () => {
    expect(Exit.isSuccess(decodeBox(box))).toBe(true);
    for (const state of [
      "running",
      "paused",
      "stopped",
      "creating",
      "deleting",
      "error",
      "unknown",
    ]) {
      expect(Exit.isSuccess(decodeBox({ ...box, state }))).toBe(true);
    }
    expect(Exit.isFailure(decodeBox({ ...box, provider: "other" }))).toBe(true);
    expect(Exit.isFailure(decodeBox({ ...box, state: "mystery" }))).toBe(true);
    expect(Exit.isFailure(decodeBox({ ...box, boxId: "" }))).toBe(true);
    expect(Exit.isFailure(decodeBox({ ...box, accountId: " " }))).toBe(true);
  });

  it("decodes the list, provision and remove payloads and results", () => {
    expect(Exit.isSuccess(decodeListInput({}))).toBe(true);
    expect(Exit.isSuccess(decodeListResult({ boxes: [box] }))).toBe(true);
    expect(Exit.isSuccess(decodeListResult({ boxes: [] }))).toBe(true);

    const provision = {
      name: "gamma",
      requestId: "123e4567-e89b-42d3-a456-426614174000",
    };
    expect(Exit.isSuccess(decodeProvisionInput(provision))).toBe(true);
    expect(Exit.isSuccess(decodeProvisionInput({ ...provision, access: "full-access" }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decodeProvisionInput({
          ...provision,
          connect: true,
          access: "full-access",
          shareProviderLogins: true,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeProvisionInput({ ...provision, shareProviderLogins: false }))).toBe(
      true,
    );
    for (const access of [
      undefined,
      "read-only",
      "approval-required",
      "auto-accept-edits",
      "auto",
    ] as const) {
      expect(
        Exit.isFailure(
          decodeProvisionInput({
            ...provision,
            connect: true,
            ...(access === undefined ? {} : { access }),
            shareProviderLogins: true,
          }),
        ),
      ).toBe(true);
    }
    expect(Exit.isSuccess(decodeProvisionResult({ box }))).toBe(true);
    const incomplete = { box, connection: "setup-needed", setupStage: "port-failed" };
    const decoded = decodeProvisionResult(incomplete);
    expect(Exit.isSuccess(decoded) && decoded.value).toEqual(incomplete);
    expect(
      Exit.isFailure(decodeProvisionResult({ ...incomplete, setupStage: "raw CLI output" })),
    ).toBe(true);
    expect(Exit.isFailure(decodeProvisionInput({ ...provision, requestId: "req-123" }))).toBe(true);
    expect(Exit.isFailure(decodeProvisionInput({ ...provision, name: "" }))).toBe(true);
    expect(Exit.isFailure(decodeProvisionInput({ name: "gamma" }))).toBe(true);

    const remove = { accountId: "4207", boxId: "box-1", confirmedName: "alpha" };
    expect(Exit.isSuccess(decodeRemoveInput(remove))).toBe(true);
    expect(Exit.isSuccess(decodeRemoveResult({ box }))).toBe(true);
    expect(Exit.isFailure(decodeRemoveInput({ ...remove, confirmedName: "" }))).toBe(true);
    expect(Exit.isFailure(decodeRemoveInput({ ...remove, boxId: "" }))).toBe(true);
    expect(Exit.isFailure(decodeRemoveInput({ ...remove, accountId: "" }))).toBe(true);
  });

  it("registers the payload and success schemas on the RPC group", () => {
    for (const [method, inputSchema, resultSchema] of [
      [WS_METHODS.sandboxesList, SandboxesListInput, SandboxesListResult],
      [WS_METHODS.sandboxesProvision, SandboxesProvisionInput, SandboxesProvisionResult],
      [WS_METHODS.sandboxesRemove, SandboxesRemoveInput, SandboxesRemoveResult],
      [WS_METHODS.sandboxesAdopt, SandboxesAdoptInput, SandboxesAdoptResult],
      [WS_METHODS.sandboxesForgetManaged, SandboxesForgetInput, SandboxesForgetResult],
    ] as const) {
      const rpc = WsRpcGroup.requests.get(method);
      expect(rpc?.payloadSchema).toBe(inputSchema);
      expect(rpc?.successSchema).toBe(resultSchema);
    }
  });

  it("guards inventory with access:read and mutation with access:write plus terminal operate", () => {
    // Mutation is guarded solely by clientRpcRequiredScopes: a single-scope
    // entry in the guard map would shadow the two-scope check, so none exists.
    expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, WS_METHODS.sandboxesList)).toBe(true);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.sandboxesList]).toBe(AuthAccessReadScope);
    expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, WS_METHODS.sandboxesProvision)).toBe(false);
    expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, WS_METHODS.sandboxesRemove)).toBe(false);
    expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, WS_METHODS.sandboxesAdopt)).toBe(false);
    expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, WS_METHODS.sandboxesForgetManaged)).toBe(false);
    expect(clientRpcRequiredScopes(WS_METHODS.sandboxesList, {})).toEqual([AuthAccessReadScope]);
    expect(clientRpcRequiredScopes(WS_METHODS.sandboxesProvision, {})).toEqual([
      AuthAccessWriteScope,
      AuthTerminalOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.sandboxesRemove, {})).toEqual([
      AuthAccessWriteScope,
      AuthTerminalOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.sandboxesAdopt, {})).toEqual([
      AuthAccessWriteScope,
      AuthTerminalOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.sandboxesForgetManaged, {})).toEqual([
      AuthAccessWriteScope,
      AuthTerminalOperateScope,
    ]);
  });

  it("builds failure messages from bounded fields only", () => {
    const error = new SandboxOperationError({
      operation: "remove",
      stage: "confirmation-failed",
      boxId: "box-1",
    });
    expect(error.message).toBe(
      "Removing a sandbox could not be confirmed against the provider (box-1); nothing further was done.",
    );
    expect(JSON.stringify(error)).not.toContain("SECRET-OUTPUT");
    expect(JSON.stringify(error)).not.toContain("alpha");

    const uncertain = new SandboxOperationError({
      operation: "provision",
      stage: "confirmation-failed",
    });
    expect(uncertain.message).toContain("Refresh Sandboxes and use Connect");
    expect(uncertain.message).toContain("cost extra");
    const bare = new SandboxOperationError({ operation: "list", stage: "not-activated" });
    expect(bare.message).toBe("Listing sandboxes failed: the instabox account is not activated.");
    expect(bare.boxId).toBeUndefined();

    const adopt = new SandboxOperationError({
      operation: "adopt",
      stage: "environment-mismatch",
      boxId: "box-1",
    });
    expect(adopt.message).toBe(
      "Connecting a sandbox failed: that environment is not a verified linked environment here (box-1).",
    );
    const forget = new SandboxOperationError({
      operation: "forget",
      stage: "stale-revision",
      boxId: "box-1",
    });
    expect(forget.message).toContain("Retiring a sandbox connection was refused");
    expect(JSON.stringify(forget)).not.toContain("alpha");
  });
});
