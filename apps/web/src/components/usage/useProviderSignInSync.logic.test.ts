import { describe, expect, it } from "vite-plus/test";

import {
  providerSignInSharingSettingsRoute,
  providerSignInSyncFeedback,
  type ProviderSignInSyncOutcome,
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
    ] satisfies ReadonlyArray<ProviderSignInSyncOutcome>) {
      const feedback = providerSignInSyncFeedback(outcome);
      expect(feedback.type).toBe("error");
      expect(feedback.actionLabel).toBe("Open sign-in sharing");
    }
  });

  it("reports only verified completion as a success, without a sharing action", () => {
    const feedback = providerSignInSyncFeedback("completed");
    expect(feedback).toEqual({
      type: "success",
      title: "Sign-in synced",
      description: "This account's sign-in was copied to its machine.",
      actionLabel: null,
    });
  });

  it("gives an accurate reason and no sharing action for delivery failures", () => {
    for (const outcome of [
      "no-delivery",
      "missing-account",
    ] satisfies ReadonlyArray<ProviderSignInSyncOutcome>) {
      const feedback = providerSignInSyncFeedback(outcome);
      expect(feedback.type).toBe("error");
      expect(feedback.title).toBe("Could not sync this sign-in");
      expect(feedback.description).toContain("Settings → Providers");
      expect(feedback.actionLabel).toBeNull();
    }
  });

  it("names the sharing state when sharing is off", () => {
    expect(providerSignInSyncFeedback("sharing-unavailable").description).toContain(
      "Sign-in sharing is off",
    );
    expect(providerSignInSyncFeedback("machine-unavailable").description).toContain(
      "cannot manage its providers",
    );
  });
});
