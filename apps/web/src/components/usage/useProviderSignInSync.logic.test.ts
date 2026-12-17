import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderSignInSyncPlan } from "@t3tools/client-runtime/state/peerLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  deliverProviderSignInSync,
  isProviderSignInSyncPending,
  providerSignInSharingSettingsRoute,
  providerSignInSyncFeedback,
  providerSignInSyncKey,
  providerSignInSyncPendingSnapshot,
  subscribeProviderSignInSyncPending,
  type ProviderSignInSyncDeps,
  type ProviderSignInSyncOutcome,
  type ProviderSignInSyncPushResult,
  type ProviderSignInSyncTarget,
} from "./useProviderSignInSync.logic";

describe("providerSignInSyncFeedback", () => {
  it("points sharing fixes at Settings → Environments with the provider-sign-ins hash", () => {
    expect(providerSignInSharingSettingsRoute).toEqual({
      to: "/settings/connections",
      hash: "provider-sign-ins",
    });
    for (const outcome of [
      "machine-unavailable",
      "sharing-unavailable",
      "off",
      "source-unavailable",
      "no-matching-instance",
    ] satisfies ReadonlyArray<ProviderSignInSyncOutcome>) {
      const feedback = providerSignInSyncFeedback(outcome);
      expect(feedback.type).toBe("error");
      expect(feedback.actionLabel).toBe("Manage sign-ins");
    }
  });

  it("reports only verified completion as a success, without a sharing action", () => {
    const feedback = providerSignInSyncFeedback("completed");
    expect(feedback).toEqual({
      type: "success",
      title: "Sign-in synced",
      description: "The receiving machine confirmed this account’s sign-in.",
      actionLabel: null,
    });
  });

  it("gives an accurate reason and no sharing action for delivery failures", () => {
    for (const outcome of ["missing-account"] satisfies ReadonlyArray<ProviderSignInSyncOutcome>) {
      const feedback = providerSignInSyncFeedback(outcome);
      expect(feedback.type).toBe("error");
      expect(feedback.title).toBe("Could not sync this sign-in");
      expect(feedback.description).toContain("Settings → Providers");
      expect(feedback.actionLabel).toBeNull();
    }
    const failure = providerSignInSyncFeedback("no-delivery");
    expect(failure.actionLabel).toBe("Manage sign-ins");
    expect(failure.description).toContain("confirm delivery");
    const missingCredential = providerSignInSyncFeedback("missing-credential");
    expect(missingCredential.type).toBe("error");
    expect(missingCredential.description).toContain("no saved sign-in");
    expect(missingCredential.actionLabel).toBeNull();
    const requestError = providerSignInSyncFeedback("sync-error");
    expect(requestError.type).toBe("error");
    expect(requestError.description).toContain("request");
    expect(requestError.actionLabel).toBeNull();
  });

  it("names the sharing state when sharing is off", () => {
    expect(providerSignInSyncFeedback("sharing-unavailable").description).toContain(
      "Sign-in sharing is off",
    );
    expect(providerSignInSyncFeedback("machine-unavailable").description).toContain(
      "cannot manage its providers",
    );
    expect(providerSignInSyncFeedback("off").description).toContain("turned off");
    expect(providerSignInSyncFeedback("source-unavailable").description).toContain(
      "selected sign-in source",
    );
    expect(providerSignInSyncFeedback("no-matching-instance").description).toContain(
      "matching account",
    );
  });
});

describe("deliverProviderSignInSync", () => {
  const dest = EnvironmentId.make("dest");
  const homeA = EnvironmentId.make("home-a");
  const homeB = EnvironmentId.make("home-b");
  const codex = ProviderDriverKind.make("codex");
  const entry: ProviderSignInSyncTarget = {
    environmentId: dest,
    instanceId: "codex",
    driver: codex,
  };
  const createDeps = (
    plan: ProviderSignInSyncPlan,
    overrides: Partial<ProviderSignInSyncDeps> = {},
  ): ProviderSignInSyncDeps => ({
    readPlan: () => plan,
    syncFromLinked: async () => ({ kind: "error" }),
    pushFromHome: async () => ({ kind: "error" }),
    refreshDestination: () => {},
    ...overrides,
  });

  it("sends nothing when the destination is off or the pinned source is unavailable", async () => {
    for (const plan of [
      { kind: "off" },
      { kind: "source-unavailable", environmentId: homeA, reason: "offline" },
    ] satisfies ReadonlyArray<ProviderSignInSyncPlan>) {
      let calls = 0;
      const outcome = await deliverProviderSignInSync(
        entry,
        createDeps(plan, {
          syncFromLinked: async () => {
            calls++;
            return { kind: "success", machinesAsked: 1 };
          },
          pushFromHome: async () => {
            calls++;
            return { kind: "success", outcome: "completed" };
          },
        }),
      );
      expect(outcome).toBe(plan.kind);
      expect(calls).toBe(0);
      expect(isProviderSignInSyncPending(entry)).toBe(false);
    }
  });

  it("pushes only from the pinned home and refreshes after a completed receipt", async () => {
    const pushes: Array<{ home: EnvironmentId; target: EnvironmentId }> = [];
    const refreshes: Array<{ environmentId: EnvironmentId; instanceId: string }> = [];
    const outcome = await deliverProviderSignInSync(
      entry,
      createDeps(
        { kind: "home-push", candidates: [homeA, homeB], pinned: true },
        {
          pushFromHome: async ({ homeEnvironmentId, targetEnvironmentId }) => {
            pushes.push({ home: homeEnvironmentId, target: targetEnvironmentId });
            return { kind: "success", outcome: "completed" };
          },
          refreshDestination: ({ environmentId, instanceId }) => {
            refreshes.push({ environmentId, instanceId: instanceId as string });
          },
        },
      ),
    );
    expect(outcome).toBe("completed");
    expect(pushes).toEqual([{ home: homeA, target: dest }]);
    expect(refreshes).toEqual([{ environmentId: dest, instanceId: "codex" }]);
    expect(isProviderSignInSyncPending(entry)).toBe(false);
  });

  it("keeps an installation error on the exact account for pinned and automatic sync", async () => {
    const delivery = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: codex,
      reason: "install-failed",
      outcome: "pending",
    } as const;
    for (const plan of [
      { kind: "home-push", candidates: [homeA], pinned: true },
      { kind: "home-push", candidates: [homeA] },
    ] as const) {
      const result = await deliverProviderSignInSync(
        entry,
        createDeps(plan, {
          pushFromHome: async () => ({ kind: "success", outcome: "unavailable", delivery }),
        }),
      );
      expect(result).toEqual(delivery);
    }
  });

  it("does not fall back after a pinned home refuses or lacks a credential", async () => {
    const cases: ReadonlyArray<readonly [ProviderSignInSyncPushResult, ProviderSignInSyncOutcome]> =
      [
        [{ kind: "success", outcome: "denied" }, "no-matching-instance"],
        [{ kind: "success", outcome: "unavailable" }, "no-delivery"],
        [{ kind: "success", outcome: "unavailable", noSignIn: true }, "missing-credential"],
        [{ kind: "error" }, "sync-error"],
      ];
    for (const [result, expected] of cases) {
      const pushes: Array<EnvironmentId> = [];
      let refreshes = 0;
      const outcome = await deliverProviderSignInSync(
        entry,
        createDeps(
          { kind: "home-push", candidates: [homeA], pinned: true },
          {
            pushFromHome: async ({ homeEnvironmentId }) => {
              pushes.push(homeEnvironmentId);
              return result;
            },
            refreshDestination: () => {
              refreshes++;
            },
          },
        ),
      );
      expect(outcome).toBe(expected);
      expect(pushes).toEqual([homeA]);
      expect(refreshes).toBe(0);
      expect(isProviderSignInSyncPending(entry)).toBe(false);
    }
  });

  it("refreshes only after a confirmed legacy pull and distinguishes failure from an error", async () => {
    let refreshes = 0;
    const refreshDestination = () => {
      refreshes++;
    };
    expect(
      await deliverProviderSignInSync(
        entry,
        createDeps(
          { kind: "legacy-pull" },
          {
            syncFromLinked: async () => ({ kind: "success", machinesAsked: 1 }),
            refreshDestination,
          },
        ),
      ),
    ).toBe("completed");
    expect(refreshes).toBe(1);
    expect(
      await deliverProviderSignInSync(
        entry,
        createDeps(
          { kind: "legacy-pull" },
          { syncFromLinked: async () => ({ kind: "success", machinesAsked: 0 }) },
        ),
      ),
    ).toBe("no-delivery");
    expect(
      await deliverProviderSignInSync(
        entry,
        createDeps({ kind: "legacy-pull" }, { syncFromLinked: async () => ({ kind: "error" }) }),
      ),
    ).toBe("sync-error");
    expect(refreshes).toBe(1);
  });

  it("ignores a second click while the same row is in flight and clears pending when it settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pushes = 0;
    const versions: Array<ReadonlySet<string>> = [];
    const unsubscribe = subscribeProviderSignInSyncPending(() => {
      versions.push(providerSignInSyncPendingSnapshot());
    });
    try {
      const deps = createDeps(
        { kind: "home-push", candidates: [homeA], pinned: true },
        {
          pushFromHome: async () => {
            pushes++;
            await gate;
            return { kind: "success", outcome: "completed" };
          },
        },
      );
      const first = deliverProviderSignInSync(entry, deps);
      expect(isProviderSignInSyncPending(entry)).toBe(true);
      expect(await deliverProviderSignInSync(entry, deps)).toBeNull();
      expect(pushes).toBe(1);
      release();

      expect(await first).toBe("completed");
      expect(isProviderSignInSyncPending(entry)).toBe(false);
      expect(versions.map((snapshot) => snapshot.has(providerSignInSyncKey(entry) ?? ""))).toEqual([
        true,
        false,
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("clears pending and reports an error when a request throws", async () => {
    const outcome = await deliverProviderSignInSync(
      entry,
      createDeps(
        { kind: "home-push", candidates: [homeA], pinned: true },
        {
          pushFromHome: async () => {
            throw new Error("offline");
          },
        },
      ),
    );
    expect(outcome).toBe("sync-error");
    expect(isProviderSignInSyncPending(entry)).toBe(false);
  });

  it("reports a missing account without reading a plan or marking the row pending", async () => {
    let plans = 0;
    const target: ProviderSignInSyncTarget = {
      environmentId: dest,
      driver: codex,
    };
    const outcome = await deliverProviderSignInSync(
      target,
      createDeps(
        { kind: "off" },
        {
          readPlan: () => {
            plans++;
            return { kind: "off" };
          },
        },
      ),
    );
    expect(outcome).toBe("missing-account");
    expect(plans).toBe(0);
    expect(isProviderSignInSyncPending(target)).toBe(false);
  });
});
