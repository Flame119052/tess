import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled", () => {
  it("shows the current limit and distinguishes an unnamed login after a session reset", async () => {
    const account: ServerProvider = {
      ...managedChatGpt("codex", "Codex"),
      auth: { status: "authenticated", email: "ada@example.org" },
      usageLimits: {
        checkedAt,
        plan: "Plus",
        windows: [
          {
            id: "session",
            label: "Session",
            kind: "session",
            usedPercent: 100,
            resetsAt: "2026-10-25T15:00:00.000Z",
          },
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 30,
            resetsAt: "2026-10-26T15:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("studio"),
        { entry: { target: { label: "Studio" } }, serverConfig: { providers: [account] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    expect(screen.container.textContent).toContain("70% left");
    expect(screen.container.textContent).toContain("Plus");
    expect(screen.container.textContent).not.toContain("AE");
    expect(screen.container.textContent?.match(/Codex/g)).toHaveLength(1);
    expect(screen.container.textContent).not.toContain("ada@example.org");
    // Session and weekly stay visible together; the elapsed session is not displaced.
    await expect.element(screen.getByText("Last reported")).toBeVisible();
    expect(screen.container.textContent).toContain("0% left");
    expect(screen.container.textContent).toContain("70% left");
  });

  it("keeps plan credits ahead of bonus credits and reveals bonus credits on demand", async () => {
    const account: ServerProvider = {
      ...managedChatGpt("qoder", "Qoder"),
      driver: ProviderDriverKind.make("qoder"),
      auth: { status: "authenticated", email: "ada@example.org" },
      usageLimits: {
        checkedAt,
        plan: "pro",
        windows: [
          {
            id: "qoder-plan-credits",
            label: "Plan credits",
            kind: "monthly",
            usedPercent: 30,
          },
          {
            id: "qoder-add-on-credits",
            label: "Add-on credits",
            kind: "other",
            usedPercent: 80,
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("studio"),
        { entry: { target: { label: "Studio" } }, serverConfig: { providers: [account] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    const text = screen.container.textContent ?? "";
    expect(text).toContain("70% left");
    expect(text.indexOf("Plan credits")).toBeLessThan(text.indexOf("Show all limits"));
    expect(text).not.toContain("Add-on credits");
    await screen.getByRole("button", { name: "Show all limits (1)" }).click();
    await expect.element(screen.getByText("Add-on credits")).toBeVisible();
  });

  it("identifies an unnamed plan and its machine instead of repeating the provider", async () => {
    const account: ServerProvider = {
      ...managedChatGpt("qoder", "Qoder"),
      driver: ProviderDriverKind.make("qoder"),
      usageLimits: {
        checkedAt,
        plan: "pro",
        windows: [{ id: "plan", label: "Plan credits", kind: "monthly", usedPercent: 30 }],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("studio"),
        { entry: { target: { label: "Studio" } }, serverConfig: { providers: [account] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    expect(screen.container.textContent).toContain("Pro");
    expect(screen.container.textContent).not.toContain("Studio");
    expect(screen.container.textContent?.match(/Qoder/g)).toHaveLength(1);
  });
  it("distinguishes two unnamed accounts on the same plan without showing machine names on rows", async () => {
    const presentations = new Map(
      ["Desk", "Studio"].map((label) => {
        const account: ServerProvider = {
          ...managedChatGpt("qoder", "Qoder"),
          driver: ProviderDriverKind.make("qoder"),
          usageLimits: {
            checkedAt,
            plan: "pro",
            credentialFingerprint: label,
            windows: [{ id: "plan", label: "Plan credits", kind: "monthly", usedPercent: 30 }],
          },
        };
        return [
          EnvironmentId.make(label),
          { entry: { target: { label } }, serverConfig: { providers: [account] } },
        ] as const;
      }),
    );
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    expect(screen.container.textContent?.match(/Plan credits/g)).toHaveLength(2);
    expect(screen.container.textContent).toContain("Pro · 2");
    for (const machine of ["Desk", "Studio"]) {
      expect(screen.container.innerText.split(machine)).toHaveLength(1);
    }
  });
  it("gives a direct account setup path when no limits are reported", async () => {
    await using screen = await render(
      <UsageLimitsPooled presentations={new Map()} now={Date.parse(checkedAt)} />,
      { router: "/usage" },
    );
    await screen.getByRole("link", { name: "Provider settings" }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/settings/providers"),
    );
  });

  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(/View your usage in ChatGPT, or use a Codex CLI subscription login/),
      )
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("Last reported")).toBeVisible();
    await screen.getByRole("button", { name: "Pooled" }).click();
    await expect.element(screen.getByText("↻ +60% for Personal in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled account states and reset times", () => {
  it("shows each named account and its reset without a legend and keeps the pool one click away", async () => {
    function account(instanceId: string, displayName: string, usedPercent: number) {
      return {
        ...managedChatGpt(instanceId, displayName),
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "session",
              label: "Session",
              kind: "session" as const,
              usedPercent,
              resetsAt: "2026-10-25T17:00:00.000Z",
            },
          ],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [account("ada", "Ada", 100), account("bob", "Bob", 40)],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Pooled")).toBeVisible();
    await expect.element(screen.getByText("2 accounts")).toBeVisible();
    await expect.element(screen.getByText("Ada", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Bob", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Ada: 0% left, resets in 1h/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Bob: 60% left, resets in 1h/ }))
      .toBeVisible();
    await expect.element(screen.getByText("1 limited")).toBeVisible();
    await screen.getByRole("button", { name: "Pooled" }).click();
    await expect.element(screen.getByText("30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +100% for Ada in 1h 0m")).toBeVisible();
  });

  it("keeps the account-level limited badge and host in the segment popover", async () => {
    const account: ServerProvider = {
      ...managedChatGpt("ada", "Ada"),
      driver: ProviderDriverKind.make("opencode"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "session",
            label: "Session",
            kind: "session",
            usedPercent: 40,
            resetsAt: "2026-10-25T18:00:00.000Z",
          },
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 100,
            resetsAt: "2026-10-25T17:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [account] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByRole("button", { name: /Ada: 0% left.*Weekly/ }))
      .toBeVisible();
    await screen.getByRole("button", { name: /Ada: 60% left/ }).click();
    await expect.element(screen.getByText("Limited", { exact: true }).last()).toBeVisible();
    await expect.element(screen.getByText("Host", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Desk", { exact: true }).last()).toBeVisible();
  });
});

describe("UsageLimitsPooled provider summary", () => {
  it("keeps reported session spending separate from unavailable pooled capacity when weekly usage is exhausted", async () => {
    const account = {
      ...managedChatGpt("custom", "Work"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly" as const,
            usedPercent: 100,
            resetsAt: "2026-10-29T17:00:00Z",
          },
          {
            id: "session",
            label: "Session",
            kind: "session" as const,
            usedPercent: 21,
            resetsAt: "2026-10-25T17:00:00Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [account] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("Limited", { exact: true })).toBeVisible();
    // Both plan allowances stay in view; the exhausted weekly does not displace the session.
    await expect
      .element(screen.getByRole("button", { name: /Work: 0% left, resets in 4d.*Weekly/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Work: 79% left, resets in 1h.*Session/ }))
      .toBeVisible();
  });
  it("keeps session, weekly, and monthly limits in kind order and reaches account details", async () => {
    const provider: ServerProvider = {
      ...managedChatGpt("go", "Go"),
      driver: ProviderDriverKind.make("opencode"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "rolling",
            label: "Rolling",
            kind: "session",
            usedPercent: 10,
            resetsAt: "2026-10-25T17:00:00.000Z",
          },
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 80,
            resetsAt: "2026-10-25T20:00:00.000Z",
          },
          {
            id: "monthly",
            label: "Monthly",
            kind: "monthly",
            usedPercent: 80,
            resetsAt: "2026-10-25T19:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    const monthly = screen.getByRole("button", { name: /Go: 20% left, resets in 3h/ });
    const weekly = screen.getByRole("button", { name: /Go: 20% left, resets in 4h/ });
    const rolling = screen.getByRole("button", { name: /Go: 90% left, resets in 1h/ });
    // Plan allowances stay stacked in kind order: session, weekly, then monthly.
    await expect.element(rolling).toBeVisible();
    await expect.element(weekly).toBeVisible();
    await expect.element(monthly).toBeVisible();
    expect(screen.container.textContent).not.toContain("Show all limits");
    const bar = monthly.element();
    expect(bar.clientWidth).toBeGreaterThanOrEqual(bar.parentElement!.clientWidth - 1);
    await rolling.click();
    await expect.element(page.getByText("Desk", { exact: true }).last()).toBeVisible();
    await userEvent.keyboard("{Escape}");
  });
});
