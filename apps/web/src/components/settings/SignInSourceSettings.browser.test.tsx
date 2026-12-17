import { EnvironmentId } from "@t3tools/contracts";
import { DateTime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { SettingsPageContainer } from "./settingsLayout";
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
