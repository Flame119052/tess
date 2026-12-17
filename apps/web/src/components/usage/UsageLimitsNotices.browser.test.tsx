import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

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
  it("leads with the available allowances and puts machine repairs in a single disclosure", async () => {
    const studio = EnvironmentId.make("studio");
    const withBalance = new Map(presentations);
    withBalance.set(studio, {
      entry: { target: { label: "Studio" } },
      serverConfig: {
        providers: [
          provider({
            displayName: "Codex",
            usageLimits: {
              checkedAt,
              windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 57 }],
            },
          }),
        ],
      },
    });
    const retried: string[] = [];
    await using screen = await render(
      <UsageLimitsPooled
        presentations={withBalance}
        now={Date.parse(checkedAt)}
        onRequestSync={() => {}}
        onRequestRetry={(entry) => {
          retried.push(entry.environmentId);
        }}
      />,
    );
    await expect.element(screen.getByText("43% left")).toBeVisible();
    expect(screen.container.querySelector("[role=alert]")).toBeNull();
    await expect.element(screen.getByText("1 provider needs attention")).toBeVisible();
    await screen.getByText("Provider setup · 2 machines").click();
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(retried).toEqual(["omarchy"]);
    await expect.element(screen.getByText("omarchy: Not signed in · 1 more")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sync sign-in" })).toBeEnabled();
  });

  it("groups problems by provider, leads with one fix, and keeps every machine's fixes a click away", async () => {
    const synced: string[] = [];
    const retried: string[] = [];
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse(checkedAt)}
        onRequestSync={(entry) => {
          synced.push(`${entry.environmentId}:${entry.driver ?? ""}`);
        }}
        onRequestRetry={(entry) => {
          retried.push(`${entry.environmentId}:${entry.instanceId ?? ""}`);
        }}
        queuedByEnvironment={
          new Map([
            ["omarchy", { label: "omarchy", count: 2 }],
            ["en", { label: "EN", count: 0 }],
          ])
        }
      />,
    );

    expect(screen.container.textContent).not.toContain("No provider on the selected environments");
    // One row per provider: Codex is signed out on two machines, Muse failed on one.
    await expect.element(screen.getByText("omarchy: Not signed in · 1 more")).toBeVisible();
    await expect.element(screen.getByText("omarchy: Unavailable")).toBeVisible();
    const alert = screen.container.querySelector<HTMLElement>("[role=alert]")!;
    const rows = () => [...alert.querySelectorAll<HTMLElement>("[data-provider-row-trigger]")];
    expect(rows()).toHaveLength(2);
    // Details stay folded until asked for.
    expect(screen.container.textContent).not.toContain("Codex CLI is not authenticated");
    expect(screen.container.textContent).not.toContain("Install CLI");

    // Each row leads with the fix for its first problem, on that problem's own machine.
    await screen.getByRole("button", { name: "Sync sign-in" }).click();
    expect(synced).toEqual(["omarchy:codex"]);
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(retried).toEqual(["omarchy:muse"]);

    // Expanding shows every machine and account with its own fix and settings link.
    await userEvent.click(rows()[0]!);
    await expect.element(screen.getByText("EN", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Codex CLI is not authenticated/).first()).toBeVisible();
    const syncButtons = screen.getByRole("button", { name: "Sync sign-in" });
    await expect.element(syncButtons).toHaveLength(3);
    await syncButtons.last().click();
    expect(synced).toEqual(["omarchy:codex", "en:codex"]);
    await expect.element(screen.getByText("Provider sign-ins")).toHaveLength(1);

    await userEvent.click(rows()[1]!);
    await expect.element(screen.getByText(/Muse Code CLI version check timed out/)).toBeVisible();
    const hrefs = [...screen.container.querySelectorAll("a")].map((link) => link.href);
    expect(
      hrefs.some(
        (href) =>
          href.includes("/settings/providers") &&
          href.includes("environmentId=en") &&
          href.includes("instanceId=codex"),
      ),
    ).toBe(true);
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
        (href) => href.includes("/settings/connections") && href.includes("#provider-sign-ins"),
      ),
    ).toBe(true);

    // Queue info shows only machines actually holding runs.
    await expect.element(screen.getByText(/omarchy · 2 runs queued/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("0 runs queued");

    // Setup gaps sit behind the quiet collapsed line, in the same provider rows.
    await expect.element(screen.getByText("Provider setup · 1 machine")).toBeVisible();
    await expect.element(screen.getByText("omarchy: Not installed")).not.toBeVisible();
    await screen.getByText("Provider setup · 1 machine").click();
    await expect.element(screen.getByText("omarchy: Not installed")).toBeVisible();
    const quickSetup = screen.container.querySelector<HTMLAnchorElement>("details a");
    expect(quickSetup?.href).toContain("environmentId=omarchy");
    expect(quickSetup?.href).toContain("instanceId=devin");
    const devinRow = screen.container.querySelector<HTMLElement>(
      "details [data-provider-row-trigger]",
    )!;
    await userEvent.click(devinRow);
    const setupLink = screen.container.querySelector<HTMLAnchorElement>("details a");
    expect(setupLink?.href).toContain("environmentId=omarchy");
    expect(setupLink?.href).toContain("instanceId=devin");
  });

  it("names the machine with a single machine's failures", async () => {
    const omarchy = presentations.get(EnvironmentId.make("omarchy"))!;
    const single = new Map([[EnvironmentId.make("omarchy"), omarchy] as const]);
    await using screen = await render(
      <UsageLimitsPooled presentations={single} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("omarchy: Unavailable")).toBeVisible();
    await userEvent.click(screen.getByText("omarchy: Unavailable"));
    await expect.element(screen.getByText("omarchy", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText(/Muse Code CLI version check timed out/)).toBeVisible();
  });
});
