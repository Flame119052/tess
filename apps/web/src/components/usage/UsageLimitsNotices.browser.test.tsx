import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const presentations = new Map([
  [
    EnvironmentId.make("omarchy"),
    {
      entry: { target: { label: "omarchy" } },
      serverConfig: {
        providers: [
          provider({
            displayName: "Codex",
            status: "error",
            auth: { status: "unauthenticated" },
            message: "Codex CLI is not authenticated. Run `codex login` and try again.",
          }),
          provider({
            driver: ProviderDriverKind.make("muse"),
            instanceId: ProviderInstanceId.make("muse"),
            displayName: "Muse Code",
            status: "error",
            auth: { status: "unknown" },
            message: "Muse Code CLI version check timed out.",
            setup: { canAuthenticate: true, canInstall: true },
          }),
          provider({
            driver: ProviderDriverKind.make("devin"),
            instanceId: ProviderInstanceId.make("devin"),
            displayName: "Devin",
            installed: false,
            status: "error",
            message: "Devin CLI (`devin`) is not installed",
          }),
        ],
      },
    },
  ],
  [
    EnvironmentId.make("en"),
    {
      entry: { target: { label: "EN" } },
      serverConfig: {
        providers: [
          provider({
            displayName: "Codex",
            status: "error",
            auth: { status: "unauthenticated" },
            message: "Codex CLI is not authenticated. Run `codex login` and try again.",
          }),
        ],
      },
    },
  ],
]);

describe("UsageLimitsPooled limit notices", () => {
  it("groups real failures per machine with actions and keeps setup noise collapsed", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse(checkedAt)}
        loginSyncDisabledEnvironmentIds={new Set(["en"])}
        onRequestSync={() => {}}
      />,
    );

    // Visible failures are grouped under their machine, with per-row actions.
    await expect.element(screen.getByText("omarchy", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("EN", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Codex CLI is not authenticated/).first()).toBeVisible();
    await expect.element(screen.getByText(/Muse Code CLI version check timed out/)).toBeVisible();
    await expect.element(screen.getByText("Sync sign-in").first()).toBeVisible();
    await expect.element(screen.getByText("Install CLI")).toBeVisible();

    // Setup noise is behind the quiet collapsed line, not shown as warnings.
    await expect.element(screen.getByText("Not set up on 1 machine")).toBeVisible();
    await expect.element(screen.getByText(/Devin CLI.*is not installed/)).not.toBeVisible();
  });
});
