import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderVersionAdvisory,
  type ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

/** A driver's product name; an unknown driver id is titleized rather than shown raw. */
export function providerDriverLabel(driver: string): string {
  const known = PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind];
  if (known !== undefined) return known;
  return driver
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
  },
  error: {
    dot: "bg-destructive",
  },
  neutral: {
    dot: "bg-muted-foreground",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const;

export type ProviderStatusKey = keyof typeof PROVIDER_STATUS_STYLES;

const AUTH_TYPE_LABELS: Readonly<Record<string, string | Msg>> = {
  chatgpt: msg("ChatGPT account"),
  chatgptDeviceCode: msg("ChatGPT account"),
  chatgptAuthTokens: msg("ChatGPT account"),
  apiKey: msg("API key"),
  api_key: msg("API key"),
  "api-key": msg("API key"),
  api: msg("API key"),
  "oauth-personal": msg("Google account"),
  "oauth-business": msg("Gemini Enterprise"),
  "agent-platform": msg("Agent Platform"),
};

/**
 * The server names a custom endpoint in English; other auth labels are product or plan names.
 * A bare auth type is a protocol value, so it shows only when it has a friendly name.
 */
export function providerAuthLabel(
  auth: Pick<ServerProvider["auth"], "label" | "type">,
  resolve: MessageResolver = m,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  if (auth.label) return auth.label;
  const known = auth.type === undefined ? undefined : AUTH_TYPE_LABELS[auth.type];
  return known === undefined ? undefined : resolve(known);
}

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

export function getProviderStatusKey(provider: ServerProvider | undefined): ProviderStatusKey {
  if (provider && !provider.enabled) return "disabled";
  if (provider && isAntigravitySignInUnchecked(provider)) return "neutral";
  return provider?.status ?? "warning";
}

export function getProviderSummary(
  provider: ServerProvider | undefined,
  resolve: MessageResolver = m,
) {
  if (!provider) {
    return {
      headline: resolve(msg("Checking…")),
      detail: null,
    };
  }
  if (!provider.enabled || provider.status === "disabled") {
    return {
      headline: resolve(msg({ context: "provider status" })`Turned off`),
      detail: null,
    };
  }
  if (!provider.installed) {
    return {
      headline: resolve(msg({ context: "provider status, the program is missing" })`Not installed`),
      detail: resolve(msg("Install it on this device to use it.")),
    };
  }
  if (provider.auth.status === "unauthenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Signed out · ${{ method: authLabel }}`)
        : resolve(msg("Signed out")),
      detail: provider.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return {
      headline: resolve(msg("Installed · Sign-in not checked yet")),
      detail: provider.message ?? null,
    };
  }
  if (provider.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        provider.message ?? resolve(msg("It is installed, but Tess could not fully check it.")),
    };
  }
  if (provider.status === "error") {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: provider.message ?? resolve(msg("It could not start.")),
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Signed in · ${{ method: authLabel }}`)
        : resolve(msg("Signed in")),
      detail: provider.message ?? null,
    };
  }
  return {
    headline: resolve(msg({ context: "provider status" })`Ready`),
    detail: provider.message ?? null,
  };
}

export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

const COMPATIBILITY_TITLES = {
  graceful: msg("Some features may not work"),
  unsupported: msg("This version is not supported"),
  broken: msg("This version has known problems"),
} as const;

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: MessageResolver = m,
): {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  readonly targetVersion: string | null;
} | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }

  const version = advisory.latestVersion;
  const versionLabel = getProviderVersionLabel(version);

  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Version ${{ version: versionLabel }} is available.`)
        : resolve(msg("A newer version is available."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

export function getProviderReinstallCommand(provider: ServerProvider | undefined) {
  const advisory = provider?.versionAdvisory;
  if (
    !provider?.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}
