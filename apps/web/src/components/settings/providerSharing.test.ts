import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderCredentialSyncStatusItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderSharing, resolveProviderSyncCopy } from "./providerSharing";

const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

function syncStatus(
  overrides: Partial<ProviderCredentialSyncStatusItem> = {},
): ProviderCredentialSyncStatusItem {
  return {
    instanceId,
    driver: codex,
    syncEnabled: true,
    support: "synced",
    fullAccessMachines: 1,
    ...overrides,
  };
}

describe("resolveProviderSharing", () => {
  it("reports a signed-in synced provider as ready to share with provenance", () => {
    expect(
      resolveProviderSharing({
        state: "ready",
        syncToLinkedMachines: true,
        syncStatus: syncStatus({
          sourceLabel: "Office",
          syncedAt: "2026-12-13T10:00:00.000Z",
        }),
      }),
    ).toEqual({
      state: "readyToShare",
      reason: undefined,
      syncedFrom: "Office",
      syncedAt: "2026-12-13T10:00:00.000Z",
    });
  });

  it("names sign-in-here providers and keeps their reason", () => {
    expect(
      resolveProviderSharing({
        state: "ready",
        syncToLinkedMachines: true,
        syncStatus: syncStatus({
          driver: ProviderDriverKind.make("muse"),
          support: "sign-in-here",
          signInReason: "Muse Code keeps its login on this machine.",
        }),
      }),
    ).toMatchObject({
      state: "signInHere",
      reason: "Muse Code keeps its login on this machine.",
    });
  });

  it("prefers missing CLI and errors over sharing copy", () => {
    expect(
      resolveProviderSharing({
        state: "notInstalled",
        syncToLinkedMachines: true,
        syncStatus: syncStatus(),
      }).state,
    ).toBe("missingCli");
    expect(
      resolveProviderSharing({
        state: "error",
        syncToLinkedMachines: true,
        syncStatus: syncStatus({ support: "sign-in-here" }),
      }).state,
    ).toBe("error");
  });

  it("reports local-only when copying is turned off or the provider is signed out", () => {
    expect(
      resolveProviderSharing({
        state: "ready",
        syncToLinkedMachines: undefined,
        syncStatus: syncStatus({ syncEnabled: false }),
      }).state,
    ).toBe("localOnly");
    expect(
      resolveProviderSharing({
        state: "ready",
        syncToLinkedMachines: false,
        syncStatus: undefined,
      }).state,
    ).toBe("localOnly");
    expect(
      resolveProviderSharing({
        state: "signedOut",
        syncToLinkedMachines: true,
        syncStatus: syncStatus(),
      }).state,
    ).toBe("needsSignIn");
  });

  it("keeps a sign-in-only provider's reason on its card", () => {
    expect(
      resolveProviderSyncCopy({
        syncToLinkedMachines: true,
        syncStatus: syncStatus({
          support: "sign-in-here",
          signInReason: "Muse Code keeps its login on this machine.",
        }),
      }),
    ).toEqual({ kind: "signInHere", reason: "Muse Code keeps its login on this machine." });
  });

  it("says local only when syncing is off or no linked machine has full access", () => {
    expect(
      resolveProviderSyncCopy({
        syncToLinkedMachines: false,
        syncStatus: syncStatus(),
      }),
    ).toEqual({ kind: "localOnly" });
    expect(
      resolveProviderSyncCopy({
        syncToLinkedMachines: true,
        syncStatus: syncStatus({ fullAccessMachines: 0 }),
      }),
    ).toEqual({ kind: "noFullAccess" });
  });

  it("names the source machine for a synced sign-in", () => {
    expect(
      resolveProviderSyncCopy({
        syncToLinkedMachines: true,
        syncStatus: syncStatus({ sourceLabel: "Office Mac" }),
      }),
    ).toEqual({ kind: "syncedFrom", sourceLabel: "Office Mac" });
  });

  it("keeps disabled and checking accounts out of sharing guidance", () => {
    expect(
      resolveProviderSharing({
        state: "disabled",
        syncToLinkedMachines: true,
        syncStatus: syncStatus(),
      }).state,
    ).toBe("disabled");
    expect(
      resolveProviderSharing({
        state: "checking",
        syncToLinkedMachines: true,
        syncStatus: undefined,
      }).state,
    ).toBe("checking");
  });
});

it.each(["nexus", "minimaxCode"])("keeps %s local before the sync status arrives", (driver) => {
  expect(
    resolveProviderSyncCopy({ driver, syncToLinkedMachines: true, syncStatus: undefined }).kind,
  ).toBe("signInHere");
});
