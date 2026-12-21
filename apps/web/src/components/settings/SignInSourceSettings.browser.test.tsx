import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSyncDeliveryItem,
} from "@t3tools/contracts";
import { DateTime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { SettingsPageContainer } from "./settingsLayout";
import { ProviderDeliveryDetails } from "./ProviderDeliveryDetails";
import { SignInSourceSettings, SignInMachineRow } from "./SignInSourceSettings";
import { sourceOption, type SignInMachine } from "./signInSource.logic";
const home = EnvironmentId.make("home");
const worker = EnvironmentId.make("worker");
const machine: SignInMachine = {
  id: worker,
  label: "Studio",
  connected: true,
  current: true,
  writable: true,
  homes: [home],
  source: { mode: "off" },
};
const signedIn = { ...machine, source: { mode: "home" as const, environmentId: home } };
const granted = (linkedAt = 10, approved = true) =>
  sourceOption(machine, {
    machine: { ...machine, id: home, label: "Mac" },
    canSend: true,
    links: [
      {
        label: "Studio",
        environmentId: worker,
        access: "full-access",
        urls: [],
        lastError: null,
        lastReachedAt: null,
        status: "reachable",
        providerLoginSync: approved,
        linkedAt: DateTime.makeUnsafe(linkedAt),
        expiresAt: DateTime.makeUnsafe(1000),
      },
    ],
  });
const fixture = () => {
  const deliver = vi.fn(async () => ({ message: "Synced to Studio", issue: false }));
  const row = (target: SignInMachine, option = granted()) => (
    <ul>
      <SignInMachineRow
        machine={target}
        options={[option]}
        deliver={deliver}
        chooseHomes={vi.fn()}
        renderRepair={() => <button type="button">Reconnect</button>}
      />
    </ul>
  );
  return { deliver, row };
};
describe("Sign-in sources", () => {
  it("shows that a home already uses its own sign-ins", async () => {
    const { row } = fixture();
    await using screen = await render(
      row({ ...machine, homes: [worker, home], source: { mode: "linked" } }, granted(10, false)),
    );
    expect(screen.container.textContent).not.toContain("Choose a home");
    await expect.element(screen.getByRole("combobox")).toHaveTextContent("This machine");
  });
  it("lets one worker choose a single home and go back to automatic backups", async () => {
    const laptop = EnvironmentId.make("laptop");
    const receiving = {
      ...signedIn,
      homes: [home, laptop],
      homeOrder: [home, laptop],
      source: { ...signedIn.source, backups: [laptop] },
    };
    const main = granted();
    const backup = { ...main, from: { ...main.from, id: laptop, label: "Laptop" } };
    const options = [main, backup];
    const { deliver } = fixture();
    const row = (machine: SignInMachine) => (
      <ul>
        <SignInMachineRow
          machine={machine}
          options={options}
          deliver={deliver}
          chooseHomes={vi.fn()}
          renderRepair={() => null}
        />
      </ul>
    );
    await using screen = await render(row(receiving));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Laptop only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save & sync" }));
    expect(deliver).toHaveBeenCalledWith(
      receiving,
      { option: backup, syncOnly: false, backups: [] },
      options,
    );
    const pinned = {
      ...receiving,
      source: { ...receiving.source, environmentId: laptop, backups: [] },
    };
    await screen.rerender(row(pinned));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Automatic · Mac" }));
    await userEvent.click(screen.getByRole("button", { name: "Save & sync" }));
    expect(deliver).toHaveBeenCalledWith(
      pinned,
      { option: main, syncOnly: false, backups: [laptop] },
      options,
    );
  });
  it("links failed and earlier-synced accounts to the machine and keeps intentional skips separate", async () => {
    const { row, deliver } = fixture();
    const providers: ProviderSyncDeliveryItem[] = [
      {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        outcome: "synced",
      },
      {
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claude_work"),
        outcome: "pending",
        reason: "keychain-failed",
      },
      {
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("opencode"),
        outcome: "declined",
        reason: "removed-here",
      },
    ];
    const result = { message: "", issue: true, providers };
    deliver.mockResolvedValueOnce(result);
    await using screen = await render(row(signedIn), {
      router: "/settings/connections#provider-sign-ins",
    });
    await userEvent.click(screen.getByRole("button", { name: "Sync now" }));
    const link = screen.getByRole("link", { name: /Claude/ });
    await expect.element(link).toBeVisible();
    const url = new URL(link.element().getAttribute("href")!, window.location.origin);
    expect(url.pathname).toBe("/settings/providers");
    expect(url.searchParams.get("environmentId")).toBe("worker");
    // No live destination state here, so no instance is deep-linked on a guess.
    expect(url.searchParams.get("instanceId")).toBeNull();
    expect(screen.getByRole("status").element().textContent).toContain("Codex");
    expect(screen.getByRole("status").element().textContent).toContain("Synced earlier");
    expect(screen.getByRole("status").element().textContent).toContain("Keychain");
    // Synced-earlier, failed and skipped names all link to the machine.
    expect(screen.getByRole("status").element().querySelectorAll("a")).toHaveLength(3);
    await userEvent.click(screen.getByText("Skipped (1)"));
    await expect.element(screen.getByText(/removed there/)).toBeVisible();
    const skippedLink = screen.getByRole("link", { name: /OpenCode/ });
    const skippedUrl = new URL(skippedLink.element().getAttribute("href")!, window.location.origin);
    expect(skippedUrl.searchParams.get("environmentId")).toBe("worker");
    expect(skippedUrl.searchParams.get("instanceId")).toBeNull();
  });
  it("stops saying sign in there once the destination verifies, and never deep-links a collision", async () => {
    const receipt = (driver: string): ProviderSyncDeliveryItem => ({
      driver: ProviderDriverKind.make(driver),
      instanceId: ProviderInstanceId.make("codex"),
      outcome: "pending",
      reason: "sign-in-here",
    });
    const liveProvider = (driver: string, auth: "authenticated" | "unauthenticated") => ({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make(driver),
      installed: true,
      enabled: true,
      // Production snapshots always carry the provider's own status.
      status: "ready" as const,
      auth: { status: auth },
    });
    const details = (
      liveDriver: string,
      auth: "authenticated" | "unauthenticated",
      receiptDriver = "codex",
    ) => (
      <ProviderDeliveryDetails
        environmentId={worker}
        providers={[receipt(receiptDriver)]}
        destination={{
          connected: true,
          providers: [liveProvider(liveDriver, auth)],
          instances: {},
        }}
      />
    );
    await using screen = await render(details("codex", "unauthenticated"));
    await expect.element(screen.getByText(/sign in there/)).toBeVisible();
    const exact = screen.getByRole("link", { name: /Codex/ });
    const exactUrl = new URL(exact.element().getAttribute("href")!, window.location.origin);
    expect(exactUrl.searchParams.get("instanceId")).toBe("codex");
    await screen.rerender(details("codex", "authenticated"));
    await expect.element(screen.getByText(/Signed in there now/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("sign in there");
    await screen.rerender(details("codex", "authenticated", "cursor"));
    const colliding = screen.getByRole("link", { name: /sign in there/ });
    const collidingUrl = new URL(colliding.element().getAttribute("href")!, window.location.origin);
    expect(collidingUrl.searchParams.get("environmentId")).toBe("worker");
    expect(collidingUrl.searchParams.get("instanceId")).toBeNull();
  });
  it("leaves an intentional Off quiet until the user elects to set up a home", async () => {
    const { row, deliver } = fixture();
    const incomplete = sourceOption(machine, {
      machine: { ...machine, id: home, label: "Mac" },
      canSend: true,
      links: [],
    });
    await using screen = await render(row(machine, incomplete));
    expect(screen.container.textContent).toContain("Automatic sign-ins off");
    expect(screen.container.textContent).not.toContain("Reconnect");
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: /Mac/ }));
    expect(screen.container.textContent).toContain("Reconnect");
    expect(deliver).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.container.textContent).not.toContain("Reconnect");
  });
  it("keeps the sign-ins page open after Settings handles the navigation", async () => {
    await using screen = await render(
      <SettingsPageContainer>
        <SignInSourceSettings
          homeIds={[]}
          onOpen={vi.fn()}
          renderRepair={() => null}
          onBack={vi.fn()}
          onAdd={null}
        />
      </SettingsPageContainer>,
      { router: "/settings/connections#provider-sign-ins" },
    );
    await screen.router?.load();
    expect(screen.router?.state.location.hash).toBe("provider-sign-ins");
  });

  it("gives the next action when a connected machine lacks a link and lets it opt out entirely", async () => {
    const { row, deliver } = fixture();
    const receiving = { ...machine, source: { mode: "linked" as const }, homes: [] };
    const incomplete = sourceOption(receiving, {
      machine: { ...machine, id: home, label: "Mac" },
      canSend: true,
      links: [],
    });
    await using screen = await render(row(receiving, incomplete));
    expect(screen.container.textContent).toContain("Link Mac to Studio with full access");
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Off" }));
    await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(deliver).toHaveBeenCalledWith(receiving, { option: null, syncOnly: false }, [
      incomplete,
    ]);
  });
  it("doesn’t tell the user to start over during their own save", async () => {
    const initial = granted(10, false);
    const { row, deliver } = fixture();
    const gate = Promise.withResolvers<{ message: string; issue: boolean }>();
    deliver.mockReturnValueOnce(gate.promise);
    await using screen = await render(row(machine, initial));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Mac" }));
    await userEvent.click(screen.getByRole("button", { name: "Save & sync" }));
    await screen.rerender(row(signedIn, initial));
    expect(screen.container.textContent).not.toContain("Connection changed");
    gate.resolve({ message: "Saved", issue: false });
    await expect.element(screen.getByText("Saved", { exact: true })).toBeVisible();
  });
  it("offers one home, asks before sending and scopes a retry to that receiver", async () => {
    await page.viewport(768, 800);
    const { row, deliver } = fixture();
    await using screen = await render(row(machine));
    await userEvent.click(screen.getByRole("combobox", { name: "Get sign-ins on Studio from" }));
    await userEvent.click(page.getByRole("option", { name: "Mac" }));
    expect(deliver).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save & sync" }));
    expect(deliver).toHaveBeenCalledWith(machine, { option: granted(), syncOnly: false }, [
      granted(),
    ]);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Synced to Studio");
    await screen.rerender(row(signedIn));
    await userEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(deliver).toHaveBeenLastCalledWith(signedIn, { option: granted(), syncOnly: true }, [
      granted(),
    ]);
  });
  it("cannot confirm a newly replaced link until reviewed again", async () => {
    const { row, deliver } = fixture();
    await using screen = await render(row(machine, granted(1, false)));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Mac" }));
    await screen.rerender(row(machine, granted(2, false)));
    await expect.element(screen.getByRole("button", { name: "Save & sync" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deliver).not.toHaveBeenCalled();
  });
  it("lets the receiver turn off without signing out or enabling any source", async () => {
    const { row, deliver } = fixture();
    await using screen = await render(row(signedIn));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Off" }));
    await expect.element(screen.getByText(/won’t sign you out/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(deliver).toHaveBeenCalledWith(signedIn, { option: null, syncOnly: false }, [granted()]);
  });
  it("offers a one-click retry for an existing eligible home and asks before restricting it", async () => {
    const { row, deliver } = fixture();
    const previous = { ...machine, source: { mode: "linked" as const } };
    await using screen = await render(row(previous));
    await userEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(deliver).toHaveBeenCalledWith(previous, { option: granted(), syncOnly: true }, [
      granted(),
    ]);
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option", { name: "Mac" }));
    await expect.element(screen.getByRole("button", { name: "Save & sync" })).toBeVisible();
    expect(deliver).toHaveBeenCalledTimes(1);
  });
  it("has a repair path for offline machines without offering a fake retry", async () => {
    const { row } = fixture();
    await using screen = await render(row({ ...signedIn, connected: false }));
    await expect.element(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sync now" })).not.toBeInTheDocument();
    await screen.rerender(row({ ...signedIn, current: false }));
    await expect.element(screen.getByText(/Update Tess/)).toBeVisible();
    await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  });
});
