import type { NexusMachineStatus } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { NexusMachineStatusView } from "./NexusMachineSettings";

const checkedAt = "2026-12-21T00:00:00.000Z";

const view = (
  status: NexusMachineStatus,
  overrides?: Partial<Parameters<typeof NexusMachineStatusView>[0]>,
) => (
  <NexusMachineStatusView
    status={status}
    error={null}
    isPending={false}
    canManage={true}
    commandPending={false}
    onStart={vi.fn()}
    onCancel={vi.fn()}
    onRefresh={vi.fn()}
    {...overrides}
  />
);

describe("NexusMachineStatusView", () => {
  it("shows local sign-in guidance when signed out", async () => {
    await using screen = await render(
      view({
        state: "signed-out",
        reason: "no-key",
        cliVersion: "0.12.10",
        checkedAt,
        signInCommand: "nexus login",
        pasteCodeCommand: "nexus login --paste-code",
        message: "Not signed in to Nexus on this machine.",
      }),
    );
    expect(screen.getByText("Not signed in to Nexus on this machine.")).toBeVisible();
    expect(screen.getByText("nexus login --paste-code")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
    expect(page.getByText(/on each machine/)).toBeVisible();
    expect(page.getByText(/does not prove an active Pro plan/)).toBeVisible();
  });

  it("calls onStart once when Sign in is clicked", async () => {
    const onStart = vi.fn();
    await using screen = await render(
      view(
        {
          state: "signed-out",
          reason: "no-key",
          checkedAt,
          signInCommand: "nexus login",
          pasteCodeCommand: "nexus login --paste-code",
          message: "Not signed in to Nexus on this machine.",
        },
        { onStart },
      ),
    );
    (screen.getByRole("button", { name: "Sign in" }).element() as HTMLButtonElement).click();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("disables Sign in while a command is pending or without manage permission", async () => {
    const status: NexusMachineStatus = {
      state: "signed-out",
      reason: "no-key",
      checkedAt,
      message: "Not signed in to Nexus on this machine.",
    };
    await using screen = await render(view(status, { commandPending: true }));
    expect(
      (screen.getByRole("button", { name: "Sign in" }).element() as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("links the sign-in page while waiting and offers cancel", async () => {
    await using screen = await render(
      view({
        state: "signed-out",
        reason: "no-key",
        checkedAt,
        signInCommand: "nexus login",
        pasteCodeCommand: "nexus login --paste-code",
        message: "Not signed in to Nexus on this machine.",
        signIn: {
          phase: "waiting",
          authorizationUrl: "https://nexus.fireworks.ai/sign-in?state=synthetic",
        },
      }),
    );
    const link = screen.getByRole("link", { name: "Open the sign-in page" });
    expect(link).toBeVisible();
    expect(link.element().getAttribute("href")).toBe(
      "https://nexus.fireworks.ai/sign-in?state=synthetic",
    );
    expect(screen.getByRole("button", { name: "Cancel sign-in" })).toBeVisible();
  });

  it("shows version and key expiry when signed in", async () => {
    await using screen = await render(
      view({
        state: "signed-in",
        cliVersion: "0.12.10",
        keyExpiresAt: "2026-12-28T00:00:00.000Z",
        backendLabel: "macOS Keychain",
        checkedAt,
        message: "Signed in on this machine. This alone does not prove an active Pro plan.",
      }),
    );
    expect(screen.getByText(/Signed in to Nexus on this machine/)).toBeVisible();
    expect(screen.getByText(/expires on 2026-12-28/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign in" }).query()).toBeNull();
    expect(screen.getByText(/OpenCode routing/).query()).toBeNull();
  });

  it("shows current routing with the off command as undo", async () => {
    await using screen = await render(
      view({
        state: "signed-in",
        checkedAt,
        opencodeRouting: "current",
        message: "Signed in on this machine. This alone does not prove an active Pro plan.",
      }),
    );
    expect(
      screen.getByText(
        "Nexus is connected to OpenCode. To restore your previous settings, run this command.",
      ),
    ).toBeVisible();
    expect(screen.getByText("nexus opencode off")).toBeVisible();
  });

  it("shows the enable command when routing is missing or stale", async () => {
    for (const [routing, text] of [
      ["missing-or-disabled", "Connect OpenCode on this machine, then refresh."],
      ["stale-key", "OpenCode has an old Nexus key. Reconnect it, then refresh."],
    ] as const) {
      await using screen = await render(
        view({
          state: "signed-in",
          checkedAt,
          opencodeRouting: routing,
          message: "Signed in on this machine. This alone does not prove an active Pro plan.",
        }),
      );
      expect(screen.getByText(text)).toBeVisible();
      expect(screen.getByText("nexus opencode")).toBeVisible();
      expect(screen.getByText("nexus opencode off").query()).toBeNull();
    }
  });

  it("shows exhausted and unknown routing without an enable command", async () => {
    await using screen = await render(
      view({
        state: "signed-in",
        checkedAt,
        opencodeRouting: "exhausted",
        message: "Signed in on this machine. This alone does not prove an active Pro plan.",
      }),
    );
    expect(screen.getByText("Nexus reports that your included usage has run out.")).toBeVisible();
    expect(screen.getByText("nexus opencode").query()).toBeNull();
    expect(screen.getByText("nexus opencode off").query()).toBeNull();
  });

  it("shows unknown routing when it could not be checked", async () => {
    await using screen = await render(
      view({
        state: "signed-in",
        checkedAt,
        opencodeRouting: "unknown",
        message: "Signed in on this machine. This alone does not prove an active Pro plan.",
      }),
    );
    expect(
      screen.getByText("Check the Nexus connection in a terminal on this machine."),
    ).toBeVisible();
  });
});
