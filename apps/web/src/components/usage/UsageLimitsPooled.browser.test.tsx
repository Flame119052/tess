import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";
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

describe("UsageLimitsPooled ChatGPT usage card", () => {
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
    await expect.element(screen.getByText("↻ +60% for Personal in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled account states and reset times", () => {
  it("labels active and limited pooled accounts and shows the next reset on the card", async () => {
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
    await expect.element(screen.getByText("1 active")).toBeVisible();
    await expect.element(screen.getByText("1 limited")).toBeVisible();
    await expect.element(screen.getByText("Resets in 1h 0m")).toBeVisible();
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

    await screen.getByText(/Session: 60% left/).click();
    await screen.getByRole("button", { name: /Ada: 60% left/ }).click();
    await expect.element(screen.getByText("Limited", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Host", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Desk", { exact: true })).toBeVisible();
  });
});

describe("UsageLimitsPooled provider summary", () => {
  it("shows the tightest limit first and keeps the other reset and account details reachable", async () => {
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
    await expect.element(monthly).toBeVisible();
    await expect.element(weekly).not.toBeInTheDocument();
    await expect.element(rolling).not.toBeInTheDocument();
    await screen.getByRole("button", { name: /Rolling.*90% left.*1h/ }).click();
    await expect.element(weekly).toBeVisible();
    await expect.element(rolling).toBeVisible();
    await rolling.click();
    await expect.element(page.getByText("Desk", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Show less" }).click();
    await expect.element(rolling).not.toBeInTheDocument();
    await expect.element(monthly).toBeVisible();
  });
});
