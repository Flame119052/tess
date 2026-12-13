import { msg } from "gt-react";

import { m } from "../../i18n/messages";

/** Settings → Environments, where the parent opens the sign-in sharing editor for this hash. */
export const providerSignInSharingSettingsRoute = {
  to: "/settings/connections",
  hash: "provider-sign-ins",
} as const;

export type ProviderSignInSyncOutcome =
  | "completed"
  | "machine-unavailable"
  | "sharing-unavailable"
  | "no-delivery"
  | "missing-account";

export type ProviderSignInSyncFeedback = {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string | null;
};

/** Toast copy for one sync attempt. Only verified completion is reported as success. */
export function providerSignInSyncFeedback(
  outcome: ProviderSignInSyncOutcome,
): ProviderSignInSyncFeedback {
  switch (outcome) {
    case "completed":
      return {
        type: "success",
        title: m(msg("Sign-in synced")),
        description: m(msg("This account's sign-in was copied to its machine.")),
        actionLabel: null,
      };
    case "machine-unavailable":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg("This machine is offline or unavailable, or you cannot manage its providers."),
        ),
        actionLabel: m(msg("Open sign-in sharing")),
      };
    case "sharing-unavailable":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "Sign-in sharing is off, or no home machine accepted this sign-in. Turn it on, then try again.",
          ),
        ),
        actionLabel: m(msg("Open sign-in sharing")),
      };
    case "no-delivery":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "No machine confirmed delivery of this sign-in. Check this account in Settings → Providers, then try again.",
          ),
        ),
        actionLabel: null,
      };
    case "missing-account":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "This account does not have the details needed to sync its sign-in. Check it in Settings → Providers.",
          ),
        ),
        actionLabel: null,
      };
  }
}
