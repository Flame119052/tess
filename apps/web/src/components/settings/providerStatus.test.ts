import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderReinstallCommand,
  getProviderSummary,
  getProviderVersionAdvisoryPresentation,
  providerDriverLabel,
} from "./providerStatus";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("providerDriverLabel", () => {
  it("shows the product name for a known driver kind", () => {
    expect(providerDriverLabel("codex")).toBe("Codex");
    expect(providerDriverLabel("claudeAgent")).toBe("Claude");
    expect(providerDriverLabel("acpRegistry")).toBe("ACP Registry");
  });

  it("reads an unknown driver kind as words instead of showing its raw id", () => {
    expect(providerDriverLabel("deepseek_harness")).toBe("Deepseek harness");
    expect(providerDriverLabel("someNewAgent")).toBe("Some New Agent");
  });
});

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Signed out",
      detail: "Run codex login.",
    });
  });
});

it("does not suggest copying a command that installs an incompatible latest version", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "supported" as const,
    latestVersionStatus: "broken" as const,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, { ...compatibility, status: "broken" }, false),
  ).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, {
      ...compatibility,
      latestVersionStatus: "supported",
    }),
  ).not.toBeNull();
});

it("shows compatibility in the version popover even when the installed version is current", () => {
  const advisory = {
    status: "current" as const,
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "broken" as const,
    latestVersionStatus: "broken" as const,
    message: "This version drops turns. Use 1.9.0.",
    recommendedRange: null,
    recommendedVersion: "1.9.0",
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "This version has known problems",
    detail: compatibility.message,
    updateCommand: null,
    emphasis: "strong",
    targetVersion: "1.9.0",
  });
  expect(
    getProviderVersionAdvisoryPresentation(undefined, {
      ...compatibility,
      status: "graceful",
      recommendedVersion: null,
      recommendedRange: ">=2.1.0",
      message: null,
    }),
  ).toEqual({
    title: "Some features may not work",
    detail: "Use >=2.1.0 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
});

it("offers a reinstall only for an install that lost its platform package", () => {
  const broken: ServerProvider = {
    ...provider,
    version: null,
    status: "error",
    message:
      "Codex app-server provider probe failed: Error: Missing optional dependency @openai/codex-linux-x64.",
    versionAdvisory: {
      status: "unknown",
      currentVersion: null,
      latestVersion: null,
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: provider.checkedAt,
      message: null,
    },
  };
  expect(getProviderReinstallCommand(broken)).toBe("npm install -g @openai/codex@latest");
  expect(getProviderReinstallCommand({ ...broken, message: "spawn codex EACCES" })).toBeNull();
  expect(getProviderReinstallCommand({ ...broken, version: "0.167.2" })).toBeNull();
  expect(
    getProviderReinstallCommand({
      ...broken,
      versionAdvisory: { ...broken.versionAdvisory!, canUpdate: false },
    }),
  ).toBeNull();
  for (const latestVersionStatus of ["broken", "unsupported"] as const) {
    expect(
      getProviderReinstallCommand({
        ...broken,
        compatibilityAdvisory: {
          status: "unknown",
          latestVersionStatus,
          recommendedRange: null,
          recommendedVersion: null,
          message: null,
        },
      }),
    ).toBeNull();
  }
});
