import { ProviderDriverKind, type UsageLimitSourceAccount } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { canManageHubAccounts, type HubAccountActions, HubAccountsView } from "./HubAccounts";

const codex = ProviderDriverKind.make("codex");
const checkedAt = "2026-12-18T10:05:00.000Z";
const weekly = (usedPercent: number) => ({
  id: "secondary",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent,
  resetsAt: "2026-12-24T10:00:00.000Z",
});
// The two accounts his Codex Hub pools on the Mac: Pro 100 and Plus.
const accounts: ReadonlyArray<UsageLimitSourceAccount> = [
  {
    id: "codex-pro.json",
    driver: codex,
    email: "owner@example.com",
    workspaceId: "acct-pro100",
    plan: "ChatGPT Pro 100 Subscription",
    usageLimits: { checkedAt, windows: [{ ...weekly(30), id: "primary" }, weekly(18)] },
  },
  {
    id: "codex-plus.json",
    driver: codex,
    email: "second@example.com",
    workspaceId: "acct-plus",
    plan: "ChatGPT Plus Subscription",
    usageLimits: { checkedAt, windows: [weekly(70)] },
  },
];
const signInUrl = "https://auth.openai.com/oauth/authorize?state=codex-1";

function fakeActions() {
  const start = vi.fn<HubAccountActions["start"]>(async () => ({
    ok: true,
    value: { url: signInUrl, state: "codex-1" },
  }));
  const check = vi.fn<HubAccountActions["check"]>(async () => ({ ok: true, value: "waiting" }));
  const remove = vi.fn<HubAccountActions["remove"]>(async () => ({ ok: true, value: undefined }));
  const openExternal = vi.fn<HubAccountActions["openExternal"]>();
  return { start, check, remove, openExternal };
}

function hub(actions: HubAccountActions, canManage = true) {
  return (
    <HubAccountsView
      hubLabel="Codex Hub"
      accounts={accounts}
      listed
      error={undefined}
      canManage={canManage}
      actions={actions}
    />
  );
}

describe("canManageHubAccounts", () => {
  it("offers no account changes on a host that does not serve them", () => {
    expect(canManageHubAccounts({}, false, true)).toBe(false);
    expect(canManageHubAccounts(undefined, false, true)).toBe(false);
  });

  it("offers account changes only where the host serves them and the client may", () => {
    const served = { hubAccountManagement: true };
    expect(canManageHubAccounts(served, false, true)).toBe(true);
    expect(canManageHubAccounts(served, true, true)).toBe(false);
    expect(canManageHubAccounts(served, false, false)).toBe(false);
  });
});

describe("HubAccountsView", () => {
  it("shows each pooled account once with its plan and tightest allowance, without claiming a pin", async () => {
    await page.viewport(900, 700);
    await using screen = await render(hub(fakeActions()));
    await expect.element(screen.getByText("owner@example.com")).toBeVisible();
    await expect.element(screen.getByText("Codex · ChatGPT Pro 100 Subscription")).toBeVisible();
    await expect.element(screen.getByText("Codex · ChatGPT Plus Subscription")).toBeVisible();
    await expect
      .element(screen.getByRole("meter", { name: "owner@example.com remaining" }))
      .toHaveAttribute("aria-valuenow", "70");
    await expect
      .element(screen.getByRole("meter", { name: "second@example.com remaining" }))
      .toHaveAttribute("aria-valuenow", "30");
    await expect
      .element(screen.getByText("The hub picks which of its accounts serves each request."))
      .toBeVisible();
  });

  it("removes only the confirmed account", async () => {
    const actions = fakeActions();
    await using screen = await render(hub(actions));
    await screen.getByRole("button", { name: "Remove second@example.com from the hub" }).click();
    await expect.element(screen.getByText("Remove second@example.com from the hub?")).toBeVisible();
    expect(actions.remove).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Remove", exact: true }).click();
    await vi.waitFor(() => expect(actions.remove).toHaveBeenCalledWith(accounts[1]));
    expect(actions.remove).toHaveBeenCalledTimes(1);
  });

  it("adds a Codex account through the hub's sign-in and finishes from a pasted callback", async () => {
    const actions = fakeActions();
    await using screen = await render(hub(actions));
    await screen.getByRole("button", { name: "Add Codex account" }).click();
    await screen.getByRole("button", { name: "Open sign-in page" }).click();
    expect(actions.start).toHaveBeenCalledTimes(1);
    expect(actions.openExternal).toHaveBeenCalledWith(signInUrl);
    actions.check.mockResolvedValue({ ok: true, value: "complete" });
    const redirect = "http://localhost:1455/auth/callback?code=abc&state=codex-1";
    await screen.getByRole("textbox").fill(redirect);
    await screen.getByRole("button", { name: "Finish sign-in" }).click();
    await vi.waitFor(() => expect(actions.check).toHaveBeenCalledWith("codex-1", redirect));
    await expect
      .element(screen.getByRole("button", { name: "Finish sign-in" }))
      .not.toBeInTheDocument();
  });

  it("shows a failed sign-in and starts a fresh one on retry", async () => {
    const actions = fakeActions();
    actions.start.mockResolvedValueOnce({ ok: false, message: "The hub did not start a sign-in." });
    await using screen = await render(hub(actions));
    await screen.getByRole("button", { name: "Add Codex account" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The hub did not start a sign-in.");
    await screen.getByRole("button", { name: "Try again" }).click();
    await expect.element(screen.getByRole("button", { name: "Open sign-in page" })).toBeVisible();
    expect(actions.start).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://hub.test/oauth/authorize?state=codex-1",
    "https://owner:secret@auth.openai.com/oauth/authorize?state=codex-1",
    "https://auth.openai.com:8443/oauth/authorize?state=codex-1",
    "http://auth.openai.com/oauth/authorize?state=codex-1",
    "https://auth.openai.com/oauth/authorize?state=other",
    "https://auth.openai.com/oauth/authorize?state=codex-1%20",
    "https://auth.openai.com/oauth/authorize?state=codex-1&state=codex-1",
    "https://auth.openai.com/oauth/authorize?state=codex-1&state=other",
    "https://auth.openai.com/oauth/authorize?state=%20",
    "https://auth.openai.com/oauth/authorize",
  ])("refuses to open a sign-in page that is not OpenAI's own: %s", async (url) => {
    const actions = fakeActions();
    actions.start.mockResolvedValue({ ok: true, value: { url, state: "codex-1" } });
    await using screen = await render(hub(actions));
    await screen.getByRole("button", { name: "Add Codex account" }).click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open sign-in page" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Copy link" }).query()).toBeNull();
    expect(screen.getByRole("textbox").query()).toBeNull();
    expect(actions.openExternal).not.toHaveBeenCalled();
    expect(actions.check).not.toHaveBeenCalled();
  });

  it("offers no account changes without permission to manage providers", async () => {
    await using screen = await render(hub(fakeActions(), false));
    await expect.element(screen.getByText("owner@example.com")).toBeVisible();
    expect(screen.getByRole("button", { name: "Add Codex account" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: /Remove/ }).query()).toBeNull();
  });
});
