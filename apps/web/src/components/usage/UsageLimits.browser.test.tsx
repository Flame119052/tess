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

function qoder(fingerprint: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("qoder"),
    driver: ProviderDriverKind.make("qoder"),
    displayName: "Qoder",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      plan: "pro",
      credentialFingerprint: fingerprint,
      windows: [
        {
          id: "plan",
          label: "Plan credits",
          kind: "monthly",
          usedPercent: 30,
          resetsAt: "2026-10-26T16:00:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

const machines = (providers: Record<string, ServerProvider[]>) =>
  new Map(
    Object.entries(providers).map(([label, list]) => [
      EnvironmentId.make(label.toLowerCase()),
      { entry: { target: { label } }, serverConfig: { providers: list } },
    ]),
  );

describe("UsageLimitsPooled account rows", () => {
  it("names accounts without machines, tells same-plan accounts apart, and links each to its settings", async () => {
    const presentations = machines({ Desk: [qoder("desk")], Studio: [qoder("studio")] });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    expect(screen.container.innerText).not.toContain("Desk");
    expect(screen.container.innerText).not.toContain("Studio");
    await expect.element(screen.getByText("Pro", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Pro · 2", { exact: true })).toBeVisible();
    // The reset is readable on the row without opening anything.
    expect(screen.container.innerText.match(/Resets in|in 1d|1d/g)?.length ?? 0).toBeGreaterThan(0);

    const links = screen.getByRole("link", { name: "Open in provider settings" });
    await expect.element(links).toHaveLength(2);
    const hrefs = links.elements().map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(
      expect.arrayContaining([
        "/settings/providers?environmentId=desk&instanceId=qoder",
        "/settings/providers?environmentId=studio&instanceId=qoder",
      ]),
    );
    expect(screen.container.querySelector("#usage-qoder")).not.toBeNull();
  });

  it("keeps the machine in the account popover", async () => {
    const presentations = machines({ Desk: [qoder("desk")] });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    await screen.getByRole("button", { name: /Pro: 70% left/ }).click();
    await expect.element(screen.getByText("Host", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Desk", { exact: true })).toBeVisible();
  });

  it("leaves out setup rows nobody chose, such as an uninstalled default", async () => {
    const devin: ServerProvider = {
      ...qoder("unused"),
      instanceId: ProviderInstanceId.make("devin"),
      driver: ProviderDriverKind.make("devin"),
      displayName: "Devin",
      installed: false,
      status: "error",
      message: "Devin CLI (`devin`) is not installed",
      usageLimits: undefined,
    };
    const presentations = machines({ Desk: [qoder("desk"), devin] });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    await expect.element(screen.getByText("Pro", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Devin");
    expect(screen.container.textContent).not.toContain("Provider setup");
  });
});

describe("UsageLimitsPooled usage access", () => {
  it("raises an account that needs usage access even while it runs on several machines", async () => {
    const blocked = (fingerprint: string) =>
      qoder(fingerprint, {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Antigravity",
        usageLimits: { checkedAt, windows: [], needsUsageAccess: true },
      });
    const presentations = machines({ Desk: [blocked("desk")], Studio: [blocked("studio")] });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    const alert = screen.container.querySelector<HTMLElement>("[role=alert]");
    expect(alert?.textContent).toContain("Antigravity");
  });
});
