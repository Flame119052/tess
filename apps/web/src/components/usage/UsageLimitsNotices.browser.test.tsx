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
    const synced: string[] = [];
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse(checkedAt)}
        onRequestSync={(entry) => synced.push(`${entry.environmentId}:${entry.driver ?? ""}`)}
        queuedByEnvironment={
          new Map([
            ["omarchy", { label: "omarchy", count: 2 }],
            ["en", { label: "EN", count: 0 }],
          ])
        }
      />,
    );

    // Visible failures are grouped under their machine, with per-row actions.
    await expect.element(screen.getByText("omarchy", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("EN", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Codex CLI is not authenticated/).first()).toBeVisible();
    await expect.element(screen.getByText(/Muse Code CLI version check timed out/)).toBeVisible();

    // Each sync-covered row asks its own machine; only the machines involved know which
    // links exist and which senders opted in. The settings remedy is always beside it.
    // A failed-to-run row never offers "Install CLI" through the sign-in sync: its path
    // is provider settings, scoped to its own machine and instance.
    const syncButtons = screen.getByText("Sync sign-in");
    await expect.element(syncButtons).toHaveLength(2);
    await expect.element(screen.getByText("Linked machines")).toHaveLength(2);
    expect(screen.container.textContent).not.toContain("Install CLI");
    await expect.element(screen.getByText("Provider settings").first()).toBeVisible();

    const hrefs = [...screen.container.querySelectorAll("a")].map((link) => link.href);
    expect(hrefs.some((href) => href.includes("/settings/providers"))).toBe(true);
    expect(
      hrefs.some(
        (href) =>
          href.includes("/settings/providers") &&
          href.includes("environmentId=omarchy") &&
          href.includes("instanceId=muse"),
      ),
    ).toBe(true);
    expect(
      hrefs.some(
        (href) => href.includes("/settings/connections") && href.includes("#linked-environments"),
      ),
    ).toBe(true);

    // Sync asks each row's own machine, not the primary.
    await syncButtons.first().click();
    await syncButtons.nth(1).click();
    expect(synced).toEqual(["omarchy:codex", "en:codex"]);

    // Queue info shows only machines actually holding runs.
    await expect.element(screen.getByText(/omarchy · 2 runs queued/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("0 runs queued");

    // Setup noise is behind the quiet collapsed line, not shown as warnings.
    await expect.element(screen.getByText("Not set up on 1 machine")).toBeVisible();
    await expect.element(screen.getByText(/Devin CLI.*is not installed/)).not.toBeVisible();
    await screen.getByText("Not set up on 1 machine").click();
    const setupLink = screen.container.querySelector<HTMLAnchorElement>("details a");
    expect(setupLink?.href).toContain("environmentId=omarchy");
    expect(setupLink?.href).toContain("instanceId=devin");
  });

  it("names the machine above a single machine's failures", async () => {
    const omarchy = presentations.get(EnvironmentId.make("omarchy"))!;
    const single = new Map([[EnvironmentId.make("omarchy"), omarchy] as const]);
    await using screen = await render(
      <UsageLimitsPooled presentations={single} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("omarchy", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Muse Code CLI version check timed out/)).toBeVisible();
  });
});
