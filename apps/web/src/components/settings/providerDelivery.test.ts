import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSyncDeliveryItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deliveryDestinationState,
  destinationInstanceLink,
  groupDeliveryLive,
  type DeliveryDestinationProvider,
  type DeliveryDestinationSnapshot,
} from "./providerDelivery";

const item = (
  instanceId: string,
  outcome: ProviderSyncDeliveryItem["outcome"],
  reason?: string,
  driver = "codex",
): ProviderSyncDeliveryItem => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(instanceId),
  outcome,
  ...(reason === undefined ? {} : { reason }),
});

const provider = (overrides: {
  readonly instanceId?: string;
  readonly driver?: string;
  readonly installed?: boolean;
  readonly enabled?: boolean;
  readonly auth?: "authenticated" | "unauthenticated" | "unknown";
  readonly checkIssue?: "transient" | "invalid";
  // Production snapshots always carry the provider's own status; "absent"
  // models an older snapshot that never reported one.
  readonly status?: "ready" | "warning" | "error" | "disabled" | "absent";
}) => {
  const status: DeliveryDestinationProvider["status"] =
    overrides.status === "absent" ? undefined : (overrides.status ?? "ready");
  return {
    instanceId: ProviderInstanceId.make(overrides.instanceId ?? "codex"),
    driver: ProviderDriverKind.make(overrides.driver ?? "codex"),
    installed: overrides.installed ?? true,
    enabled: overrides.enabled ?? true,
    auth: { status: overrides.auth ?? "authenticated" },
    ...(overrides.checkIssue === undefined ? {} : { checkIssue: overrides.checkIssue }),
    ...(status === undefined ? {} : { status }),
  };
};

const destination = (
  overrides: Partial<DeliveryDestinationSnapshot> = {},
): DeliveryDestinationSnapshot => ({
  connected: true,
  providers: [],
  instances: {},
  ...overrides,
});

describe("delivery destination state", () => {
  it("verifies only an installed, enabled, authenticated exact instance", () => {
    const ready = destination({ providers: [provider({})] });
    expect(deliveryDestinationState(item("codex", "synced"), ready)).toBe("ready");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ auth: "unauthenticated" })] }),
      ),
    ).toBe("signed-out");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ installed: false })] }),
      ),
    ).toBe("not-installed");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ enabled: false })] }),
      ),
    ).toBe("disabled");
    // A failed check says nothing verified, so it can neither pass nor fail the account.
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ checkIssue: "transient" })] }),
      ),
    ).toBe("unknown");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ auth: "unknown" })] }),
      ),
    ).toBe("unknown");
    // Authenticated alone is a stale snapshot when the provider itself is not
    // ready: warning, error and disabled all stay unverified, as does a
    // snapshot that never reported a status.
    for (const status of ["warning", "error", "disabled", "absent"] as const) {
      expect(
        deliveryDestinationState(
          item("codex", "synced"),
          destination({ providers: [provider({ status })] }),
        ),
      ).toBe("unknown");
    }
  });

  it("never verifies an offline destination, a missing old instance, or a name collision", () => {
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ connected: false, providers: [provider({})] }),
      ),
    ).toBe("unknown");
    expect(deliveryDestinationState(item("codex_old", "synced"), destination())).toBe("missing");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ providers: [provider({ driver: "cursor" })] }),
      ),
    ).toBe("collision");
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({ instances: { codex: { driver: ProviderDriverKind.make("cursor") } } }),
      ),
    ).toBe("collision");
    // A configured instance whose provider has not reported yet is still unverified.
    expect(
      deliveryDestinationState(
        item("codex", "pending", "installing"),
        destination({ instances: { codex: { driver: ProviderDriverKind.make("codex") } } }),
      ),
    ).toBe("unknown");
    expect(deliveryDestinationState(item("codex", "synced"), null)).toBe("unknown");
    expect(
      deliveryDestinationState(item("codex", "synced"), destination({ providers: undefined })),
    ).toBe("unknown");
    // A configured instance under another driver is a collision even before
    // that machine has reported its providers here.
    expect(
      deliveryDestinationState(
        item("codex", "synced"),
        destination({
          providers: undefined,
          instances: { codex: { driver: ProviderDriverKind.make("cursor") } },
        }),
      ),
    ).toBe("collision");
  });

  it("deep-links only to a confirmed exact instance, never to a colliding or missing one", () => {
    const readyItem = item("codex", "pending", "sign-in-here");
    expect(destinationInstanceLink(readyItem, "ready")).toBe(readyItem.instanceId);
    expect(destinationInstanceLink(readyItem, "signed-out")).toBe(readyItem.instanceId);
    expect(destinationInstanceLink(readyItem, "not-installed")).toBe(readyItem.instanceId);
    expect(destinationInstanceLink(readyItem, "collision")).toBeNull();
    expect(destinationInstanceLink(readyItem, "missing")).toBeNull();
    expect(destinationInstanceLink(readyItem, "unknown")).toBeNull();
  });
});

describe("live delivery groups", () => {
  it("replaces a stale sign-in-there receipt once the destination is signed in", () => {
    const stale = item("codex", "pending", "sign-in-here");
    const installing = item("muse", "pending", "installing", "muse");
    const groups = groupDeliveryLive([stale, installing], (entry) =>
      entry.instanceId === stale.instanceId
        ? "ready"
        : deliveryDestinationState(
            entry,
            destination({ providers: [provider({ instanceId: "muse", driver: "muse" })] }),
          ),
    );
    expect(groups.verified).toEqual([stale, installing]);
    expect(groups.installing).toEqual([]);
    expect(groups.syncedEarlier).toEqual([]);
  });

  it("keeps a synced receipt historical until the destination verifies it", () => {
    const synced = item("codex", "synced");
    expect(groupDeliveryLive([synced], () => "signed-out").syncedEarlier).toEqual([synced]);
    expect(groupDeliveryLive([synced], () => "unknown").syncedEarlier).toEqual([synced]);
    expect(groupDeliveryLive([synced], () => "ready").verified).toEqual([synced]);
    // Against the destination's real state, an authenticated snapshot whose
    // provider status is warning or error is stale: the receipt falls back
    // to synced earlier instead of verified, and a stale sign-in-there
    // failure stays an issue rather than settling.
    for (const status of ["warning", "error"] as const) {
      const live = destination({ providers: [provider({ status })] });
      const stateOf = (entry: ProviderSyncDeliveryItem) => deliveryDestinationState(entry, live);
      expect(groupDeliveryLive([synced], stateOf).syncedEarlier).toEqual([synced]);
      const stale = item("codex", "pending", "sign-in-here");
      expect(groupDeliveryLive([stale], stateOf).issues).toEqual([stale]);
    }
  });

  it("does not let a ready destination settle an identity-blocked receipt", () => {
    for (const reason of ["other-account", "shared-sign-in", "custom-sign-in"]) {
      const blocked = item("codex", "pending", reason);
      const groups = groupDeliveryLive([blocked], () => "ready");
      expect(groups.verified).toEqual([]);
      expect(groups.issues).toEqual([blocked]);
    }
    const declined = item("codex", "declined", "kept-newer-local");
    const groups = groupDeliveryLive([declined], () => "ready");
    expect(groups.verified).toEqual([]);
    expect(groups.skipped).toEqual([declined]);
  });

  it("does not let a ready destination settle policy receipts or unknown future reasons", () => {
    for (const reason of [
      "not-a-home",
      "needs-update",
      "source-signed-out",
      "backup-changed",
      "primary-unknown",
    ]) {
      const blocked = item("codex", "pending", reason);
      const groups = groupDeliveryLive([blocked], () => "ready");
      expect(groups.verified).toEqual([]);
      expect(groups.issues).toEqual([blocked]);
    }
    // A reason this build does not know may be identity- or policy-shaped, so
    // a pending receipt fails closed; only an already-synced landing upgrades.
    const future = item("codex", "pending", "some-future-reason");
    expect(groupDeliveryLive([future], () => "ready").issues).toEqual([future]);
    const futureSynced = item("codex", "synced", "some-future-reason");
    expect(groupDeliveryLive([futureSynced], () => "ready").verified).toEqual([futureSynced]);
    // No reason at all on a pending receipt is the plain "no confirmation"
    // case, which a ready destination now contradicts.
    const unconfirmed = item("codex", "pending");
    expect(groupDeliveryLive([unconfirmed], () => "ready").verified).toEqual([unconfirmed]);
  });
});
