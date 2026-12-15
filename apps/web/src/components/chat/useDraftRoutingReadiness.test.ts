import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { refreshRoutingAccounts } from "./useDraftRoutingReadiness";

const environmentId = EnvironmentId.make("desk");
const instanceId = ProviderInstanceId.make("codex");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: "1.0.0",
  checkedAt: "2026-12-15T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const selection = { instanceId, model: "gpt-5" };

function checkReturning(
  result: AtomCommandResult<{ readonly providers: readonly ServerProvider[] }, unknown>,
) {
  return vi.fn(async () => result);
}

describe("refreshRoutingAccounts", () => {
  it("returns the verified account for the selected instance", async () => {
    const check = checkReturning(AsyncResult.success({ providers: [provider] }));
    const fresh = await refreshRoutingAccounts({
      environmentId,
      providers: [provider],
      selections: [selection],
      cwd: "/workspace",
      check,
    });
    expect(fresh).toEqual([provider]);
    expect(check).toHaveBeenCalledWith(
      { environmentId, input: { instanceId, routingModels: ["gpt-5"] } },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("treats a timed-out or rejected check as unverified so Send can offer a retry", async () => {
    const check = vi.fn(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const fresh = await refreshRoutingAccounts({
      environmentId,
      providers: [provider],
      selections: [selection],
      cwd: "/workspace",
      check,
      timeoutMs: 10,
    });
    expect(fresh).toEqual([]);
  });

  it("rejects a reply for another account or driver", async () => {
    const other = { ...provider, instanceId: ProviderInstanceId.make("other") };
    const check = checkReturning(AsyncResult.success({ providers: [other] }));
    expect(
      await refreshRoutingAccounts({
        environmentId,
        providers: [provider],
        selections: [selection],
        cwd: undefined,
        check,
      }),
    ).toEqual([]);
  });
});
