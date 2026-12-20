import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  SandboxOperationError,
  type SandboxBox,
  type SandboxManagedLink,
  type SandboxesAdoptInput,
  type SandboxesAdoptResult,
  type SandboxesProvisionResult,
  type SandboxesRemoveInput,
  type SandboxesRemoveResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { ToastProvider } from "../ui/toast";
import { render } from "../../../test/render";
import type { PrimarySandboxes } from "~/state/sandboxes";
import { SandboxesSettingsView, type SandboxesActions } from "./SandboxesSettings";

const alpha: SandboxBox = {
  provider: "instabox",
  accountId: "123",
  boxId: "box-1",
  name: "alpha",
  state: "running",
};
const betaUnknown: SandboxBox = { ...alpha, boxId: "box-2", name: "beta", state: "unknown" };
const freshBox: SandboxBox = {
  provider: "instabox",
  accountId: "123",
  boxId: "box-9",
  name: "fresh-box",
  state: "creating",
};
const freshRunningBox: SandboxBox = { ...freshBox, state: "running" };

const activeLink = (overrides: Partial<SandboxManagedLink> = {}): SandboxManagedLink => ({
  provider: "instabox",
  accountId: "123",
  boxId: "box-1",
  environmentId: "primary",
  targetEnvironmentId: "box-env",
  origin: "created",
  state: "active",
  revision: 1,
  access: "full-access",
  providerLoginSync: true,
  ...overrides,
});

const unverifiedLink = (overrides: Partial<SandboxManagedLink> = {}): SandboxManagedLink => ({
  provider: "instabox",
  accountId: "123",
  boxId: "box-1",
  environmentId: "primary",
  origin: "created",
  state: "active",
  revision: 1,
  ...overrides,
});

interface SandboxesBoundary {
  readonly data: PrimarySandboxes;
  readonly actions: SandboxesActions;
  readonly provision: ReturnType<typeof makeProvision>;
  readonly remove: ReturnType<typeof makeRemove>;
  readonly adopt: ReturnType<typeof makeAdopt>;
  readonly refresh: ReturnType<typeof vi.fn>;
}

function makeProvision() {
  return vi.fn(
    async (
      _value: Parameters<SandboxesActions["provision"]>[0],
    ): Promise<AtomCommandResult<SandboxesProvisionResult, unknown>> =>
      AsyncResult.success({ box: freshBox }),
  );
}

function makeRemove() {
  return vi.fn(
    async (
      _value: Parameters<SandboxesActions["remove"]>[0],
    ): Promise<AtomCommandResult<SandboxesRemoveResult, unknown>> =>
      AsyncResult.success({ box: alpha }),
  );
}

function makeAdopt() {
  return vi.fn(
    async (_value: {
      readonly environmentId: EnvironmentId;
      readonly input: SandboxesAdoptInput;
    }): Promise<AtomCommandResult<SandboxesAdoptResult, unknown>> =>
      AsyncResult.success({ link: activeLink() }),
  );
}

function setup(
  overrides: {
    boxes?: ReadonlyArray<SandboxBox>;
    links?: ReadonlyArray<SandboxManagedLink>;
    error?: string | null;
    canProvision?: boolean;
    canRemove?: boolean;
    canAdopt?: boolean;
    isRefreshing?: boolean;
  } = {},
): SandboxesBoundary {
  const provision = makeProvision();
  const remove = makeRemove();
  const adopt = makeAdopt();
  const refresh = vi.fn();
  return {
    data: {
      environmentId: EnvironmentId.make("primary"),
      boxes: overrides.boxes ?? [alpha, betaUnknown],
      links: overrides.links ?? [],
      error: overrides.error ?? null,
      isPending: false,
      isRefreshing: overrides.isRefreshing ?? false,
      refresh,
      canProvision: overrides.canProvision ?? true,
      canRemove: overrides.canRemove ?? true,
      canAdopt: overrides.canAdopt ?? true,
    },
    actions: { provision, remove, adopt },
    provision,
    remove,
    adopt,
    refresh,
  };
}

function SandboxesHarness({ boundary }: { readonly boundary: SandboxesBoundary }) {
  const [opened, setOpened] = useState(false);
  return (
    <ToastProvider position="bottom-left">
      <SandboxesSettingsView
        opened={opened}
        onOpenedChange={setOpened}
        data={boundary.data}
        actions={boundary.actions}
      />
    </ToastProvider>
  );
}

describe("SandboxesSettings", () => {
  it("explains which link retirement can remove and submits just the confirmed connection", async () => {
    const link = activeLink({ state: "quarantined", revision: 8 });
    const boundary = setup({ boxes: [], links: [link] });
    const forgetManaged = vi.fn<NonNullable<SandboxesActions["forgetManaged"]>>(async () =>
      AsyncResult.success({ link: { ...link, state: "forgotten", revision: 9 } }),
    );
    await using _screen = await render(
      <SandboxesHarness
        boundary={{
          ...boundary,
          data: { ...boundary.data, canForgetManaged: true },
          actions: { ...boundary.actions, forgetManaged },
        }}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Retire connection" }));
    const dialog = page.getByRole("dialog", { name: "Retire this sandbox connection?" });
    await expect.element(dialog.getByText(/Links you added yourself/)).toBeVisible();
    expect(forgetManaged).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Retire connection" }));
    expect(forgetManaged).toHaveBeenCalledExactlyOnceWith({
      environmentId: "primary",
      input: { accountId: "123", boxId: "box-1", environmentId: "primary", expectedRevision: 8 },
    });
    await expect
      .element(page.getByText("Your threads and history stay.", { exact: true }))
      .toBeVisible();
  });

  it("loads nothing until opened, then lists boxes by identity and refuses removal of an unknown state", async () => {
    const boundary = setup();
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);

    await expect.element(page.getByRole("button", { name: "Show sandboxes" })).toBeVisible();
    expect(
      page.getByRole("button", { name: "Show sandboxes" }).element().closest("section")?.id,
    ).toBe("sandboxes");
    await expect.element(page.getByText("alpha")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));

    await expect.element(page.getByText("alpha")).toBeVisible();
    await expect.element(page.getByText(/Account 123 · box-1/)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Remove", exact: true }).nth(0))
      .toBeEnabled();
    await expect.element(page.getByText(/Unknown state/)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Remove", exact: true }).nth(1))
      .toBeDisabled();
  });

  it("shows cached sandboxes and a refreshing label instead of an empty loading state", async () => {
    const boundary = setup({ isRefreshing: true });
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await expect.element(page.getByText("alpha")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Refreshing…" })).toBeVisible();
    await expect.element(page.getByText("Loading sandboxes…")).not.toBeInTheDocument();
  });

  it("requires the cost acknowledgement to create, and a second click while creating starts no second box", async () => {
    const boundary = setup();
    let finish: ((value: AtomCommandResult<SandboxesProvisionResult, unknown>) => void) | undefined;
    boundary.provision.mockImplementationOnce(
      () =>
        new Promise<AtomCommandResult<SandboxesProvisionResult, unknown>>((resolve) => {
          finish = resolve;
        }),
    );
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));

    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await expect
      .element(page.getByRole("button", { name: "Create sandbox", exact: true }))
      .toBeDisabled();
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledOnce());
    const input = boundary.provision.mock.calls[0]![0].input;
    expect(input).toMatchObject({ name: "fresh-box" });
    expect(input.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(input.connect).toBeUndefined();
    await expect.element(page.getByRole("button", { name: "Creating…" })).toBeDisabled();

    finish!(AsyncResult.success({ box: freshBox }));
    // Closed and reset: the panel button opens a fresh, empty dialog again.
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    expect((page.getByPlaceholder("Sandbox name").element() as HTMLInputElement).value).toBe("");
    expect(boundary.provision).toHaveBeenCalledOnce();
  });

  it("retries a failed creation with the same request id, so it cannot create a second box", async () => {
    const boundary = setup();
    boundary.provision
      .mockReset()
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new Error("Provisioning a sandbox failed. SECRET-RAW-CAUSE token=abc")),
        ),
      )
      .mockResolvedValueOnce(AsyncResult.success({ box: freshBox }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await expect.element(page.getByText(/couldn't confirm fresh-box was created/)).toBeVisible();
    const alertText = page.getByRole("dialog").getByRole("alert").element().textContent ?? "";
    expect(alertText).toContain("Retry with fresh-box");
    expect(alertText).toContain("new purchase");
    expect(alertText).not.toContain("SECRET-RAW-CAUSE");
    expect(alertText).not.toContain("Provisioning a sandbox failed");
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledTimes(2));
    expect(boundary.provision.mock.calls[1]![0].input).toEqual(
      boundary.provision.mock.calls[0]![0].input,
    );
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    expect((page.getByPlaceholder("Sandbox name").element() as HTMLInputElement).value).toBe("");
  });

  it("keeps an uncertain purchase visible and asks about cost again for another name", async () => {
    const boundary = setup();
    boundary.provision.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Provisioning a sandbox failed."))),
    );
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    const name = page.getByPlaceholder("Sandbox name");
    const cost = page.getByRole("checkbox", {
      name: "I understand creating this sandbox may incur cost",
    });
    const create = page.getByRole("button", { name: "Create sandbox", exact: true });
    await userEvent.fill(name, "first-box");
    await userEvent.click(cost);
    await userEvent.click(create);
    await expect.element(page.getByText(/couldn't confirm first-box was created/)).toBeVisible();
    await userEvent.fill(name, "another-box");
    const alert = page.getByRole("dialog").getByRole("alert");
    expect(alert.elements()).toHaveLength(1);
    expect(alert.element().textContent).toContain("first-box");
    await expect.element(page.getByText(/is different from the unconfirmed/)).toBeVisible();
    const warningText = page.getByText(/is different from the unconfirmed/).element().textContent;
    expect(warningText).toContain("starts a new purchase");
    expect(warningText).toContain("first-box");
    expect(warningText).toContain("another-box");
    await expect.element(create).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toContain("first-box");
    await userEvent.fill(name, "another-box");
    await expect.element(page.getByText(/is different from the unconfirmed/)).toBeVisible();
    await expect.element(create).toBeDisabled();
    await userEvent.click(cost);
    await userEvent.click(create);
    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledTimes(2));
    const original = boundary.provision.mock.calls[0]![0].input;
    const next = boundary.provision.mock.calls[1]![0].input;
    expect(next.name).toBe("another-box");
    expect(next.requestId).not.toBe(original.requestId);
  });

  it("removes only on the exact typed name, shows an unconfirmed removal as a failure, and retries by identity", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.remove
      .mockReset()
      .mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new Error("Removing a sandbox failed. SECRET-RAW-CAUSE"))),
      )
      .mockResolvedValueOnce(AsyncResult.success({ box: alpha }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));

    await expect.element(page.getByPlaceholder("alpha")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("alpha"), "Alpha");
    await expect.element(page.getByRole("button", { name: "Remove permanently" })).toBeDisabled();
    await userEvent.fill(page.getByPlaceholder("alpha"), "alpha");
    await userEvent.click(page.getByRole("button", { name: "Remove permanently" }));

    await expect.element(page.getByText(/couldn't confirm it was removed/)).toBeVisible();
    const removeAlertText = page.getByRole("dialog").getByRole("alert").element().textContent ?? "";
    expect(removeAlertText).toContain("Refresh the list");
    expect(removeAlertText).not.toContain("SECRET-RAW-CAUSE");
    expect(removeAlertText).not.toContain("Removing a sandbox failed");
    expect(boundary.remove).toHaveBeenCalledOnce();
    expect(boundary.remove.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-1",
      confirmedName: "alpha",
    } satisfies SandboxesRemoveInput);

    await userEvent.click(page.getByRole("button", { name: "Remove permanently" }));
    await vi.waitFor(() => expect(boundary.remove).toHaveBeenCalledTimes(2));
    expect(boundary.remove.mock.calls[1]![0].input).toEqual(
      boundary.remove.mock.calls[0]![0].input,
    );
    // Closed and reset: removing again starts with an empty confirmation.
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));
    await expect.element(page.getByPlaceholder("alpha")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Remove permanently" })).toBeDisabled();
  });

  it("gates create and remove on permission, and shows a list failure with retry", async () => {
    {
      const boundary = setup({ canProvision: false, canRemove: false, canAdopt: false });
      await using _screen = await render(<SandboxesHarness boundary={boundary} />);
      await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
      await expect.element(page.getByRole("button", { name: "Create a sandbox" })).toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Remove", exact: true }).first())
        .toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Connect to Tess" }))
        .not.toBeInTheDocument();
      expect(boundary.provision).not.toHaveBeenCalled();
      expect(boundary.remove).not.toHaveBeenCalled();
      expect(boundary.adopt).not.toHaveBeenCalled();
    }
    {
      const boundary = setup({
        boxes: [],
        error: "Listing sandboxes failed: the instabox CLI did not complete.",
      });
      await using _screen = await render(<SandboxesHarness boundary={boundary} />);
      await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
      await expect.element(page.getByText("Could not load sandboxes")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Retry" }));
      expect(boundary.refresh).toHaveBeenCalledOnce();
    }
  });

  it("requires explicit consent before Connect and reports a verified link", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.adopt.mockResolvedValueOnce(AsyncResult.success({ link: activeLink() }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Connect to Tess" }));

    expect(boundary.adopt).not.toHaveBeenCalled();
    await expect
      .element(page.getByText(/public HTTPS address protected by Tess sign-in/))
      .toBeVisible();
    await expect.element(page.getByText(/can send work to the sandbox/)).toBeVisible();
    const accessPicker = page.getByRole("combobox", {
      name: "What agents here may do in this sandbox",
    });
    await expect.element(accessPicker).toHaveTextContent("Full access");
    const shareLogins = page.getByRole("checkbox", {
      name: "Share my provider logins with this sandbox",
    });
    await expect.element(shareLogins).not.toBeChecked();
    await expect.element(shareLogins).toBeEnabled();
    await expect
      .element(page.getByText(/Provider logins stay on this computer and are not sent/))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-1",
      connect: true,
      access: "full-access",
      shareProviderLogins: false,
    } satisfies SandboxesAdoptInput);
    await expect
      .element(page.getByText(/This computer can now send work to the sandbox/))
      .toBeVisible();
  });

  it("keeps a missing connection result created without reporting connected", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.provision.mockReset().mockResolvedValueOnce(AsyncResult.success({ box: freshBox }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await expect
      .element(page.getByText(/Created, but not connected\. Use Connect on its row when/))
      .toBeVisible();
    await expect.element(page.getByText(/Use Connect on this row\. No new purchase/)).toBeVisible();
    await expect.element(page.getByText(/Created and connected sandbox/)).not.toBeInTheDocument();
    expect(boundary.provision.mock.calls[0]![0].input.connect).toBeUndefined();
  });

  it("reports setup-needed as created and retries Connect on the existing row", async () => {
    const boundary = setup({
      boxes: [alpha, freshRunningBox],
      links: [activeLink(), unverifiedLink({ boxId: "box-9" })],
    });
    boundary.provision
      .mockReset()
      .mockResolvedValueOnce(
        AsyncResult.success({ box: freshRunningBox, connection: "setup-needed" }),
      );
    boundary.adopt.mockResolvedValueOnce(
      AsyncResult.success({ link: activeLink({ boxId: "box-9" }) }),
    );
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await expect.element(page.getByText("Connected here.")).toBeVisible();
    await expect
      .element(page.getByText(/Not connected yet\. Use Connect on this row to finish setup/))
      .toBeVisible();
    const connectButton = page.getByRole("button", { name: "Connect to Tess" });
    await expect.element(connectButton).toBeVisible();
    expect(connectButton.element().className).toContain("bg-primary");

    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Set up Tess on this sandbox" }));
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await expect
      .element(page.getByText(/Use Connect on its row to finish without creating another/))
      .toBeVisible();
    expect(boundary.provision).toHaveBeenCalledOnce();

    await userEvent.click(page.getByRole("button", { name: "Connect to Tess" }));
    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-9",
      connect: true,
      access: "full-access",
      shareProviderLogins: false,
    } satisfies SandboxesAdoptInput);
    expect(boundary.provision).toHaveBeenCalledOnce();
    await expect
      .element(page.getByText(/This computer can now send work to the sandbox/))
      .toBeVisible();
  });

  it("keeps Tess setup default off and sends connect only when chosen", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.provision
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success({ box: freshBox }))
      .mockResolvedValueOnce(AsyncResult.success({ box: freshBox, connection: "linked" }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));

    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));
    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledOnce());
    expect(boundary.provision.mock.calls[0]![0].input.connect).toBeUndefined();

    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Set up Tess on this sandbox" }));
    await expect
      .element(page.getByRole("checkbox", { name: "Share my provider logins with this sandbox" }))
      .not.toBeChecked();
    await expect
      .element(page.getByText(/Provider logins stay on this computer and are not sent/))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledTimes(2));
    expect(boundary.provision.mock.calls[1]![0].input).toMatchObject({
      connect: true,
      access: "full-access",
      shareProviderLogins: false,
    });
    await expect
      .element(page.getByText(/This computer can now send work to the sandbox/))
      .toBeVisible();
  });

  it("shows stage-specific next steps for a created but unconnected sandbox", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.provision.mockReset().mockResolvedValueOnce(
      AsyncResult.success({
        box: freshRunningBox,
        connection: "setup-needed",
        setupStage: "port-failed",
      }),
    );
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));

    await expect.element(page.getByText(/Created, but not connected here yet/)).toBeVisible();
    expect(page.getByRole("button", { name: "Connect to Tess" }).element().className).toContain(
      "bg-primary",
    );

    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Set up Tess on this sandbox" }));
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await expect.element(page.getByText(/couldn't publish a verified HTTPS address/)).toBeVisible();
    await expect.element(page.getByText(/Use Connect on its row to try again/)).toBeVisible();
    await expect.element(page.getByText(/No new purchase\./)).toBeVisible();
    expect(boundary.provision).toHaveBeenCalledOnce();
  });

  it("maps each Connect failure stage to next steps without raw causes, retrying the same box", async () => {
    const boundary = setup({ boxes: [alpha] });
    const stages: ReadonlyArray<{
      readonly stage: SandboxOperationError["stage"];
      readonly pattern: RegExp;
    }> = [
      { stage: "pairing-failed", pattern: /fresh pairing code/ },
      { stage: "version-mismatch", pattern: /Match the Tess version/ },
      { stage: "port-failed", pattern: /couldn't publish a verified HTTPS address/ },
      { stage: "setup-failed", pattern: /couldn't install or start/ },
      { stage: "link-unreachable", pattern: /Check your connection/ },
    ];
    boundary.adopt.mockReset();
    for (const { stage } of stages) {
      boundary.adopt.mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new SandboxOperationError({ operation: "adopt", stage }))),
      );
    }
    boundary.adopt.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("raw SECRET-RAW-CAUSE stack trace"))),
    );
    boundary.adopt.mockResolvedValueOnce(AsyncResult.success({ link: activeLink() }));

    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Connect to Tess" }));
    await expect.element(page.getByText(/No new purchase is made/)).toBeVisible();
    expect(boundary.adopt).not.toHaveBeenCalled();

    for (const { pattern } of stages) {
      await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
      await vi.waitFor(() =>
        expect(page.getByRole("alert").element().textContent ?? "").toMatch(pattern),
      );
      expect(page.getByRole("alert").element().textContent ?? "").not.toContain("SECRET-RAW-CAUSE");
    }
    // An unknown failure still gets safe guidance, never the raw cause.
    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() =>
      expect(page.getByRole("alert").element().textContent ?? "").toContain(
        "Connect again on this same sandbox",
      ),
    );
    const fallback = page.getByRole("alert").element().textContent ?? "";
    expect(fallback).not.toContain("SECRET-RAW-CAUSE");
    expect(fallback).not.toContain("stack trace");

    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledTimes(stages.length + 2));
    for (const call of boundary.adopt.mock.calls) {
      expect(call[0]!.input).toEqual({
        accountId: "123",
        boxId: "box-1",
        connect: true,
        access: "full-access",
        shareProviderLogins: false,
      } satisfies SandboxesAdoptInput);
    }
    expect(boundary.provision).not.toHaveBeenCalled();
    await expect
      .element(page.getByText(/This computer can now send work to the sandbox/))
      .toBeVisible();
  });

  it("sends chosen access and explicit provider login sharing when creating a connected sandbox", async () => {
    const boundary = setup({ boxes: [alpha] });
    boundary.provision
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success({ box: freshBox, connection: "linked" }));
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Set up Tess on this sandbox" }));
    const shareLogins = page.getByRole("checkbox", {
      name: "Share my provider logins with this sandbox",
    });
    await expect.element(shareLogins).not.toBeChecked();
    await userEvent.click(shareLogins);
    await expect.element(shareLogins).toBeChecked();
    await expect
      .element(page.getByText(/Agents in this sandbox can use your saved provider logins/))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledOnce());
    expect(boundary.provision.mock.calls[0]![0].input).toMatchObject({
      name: "fresh-box",
      connect: true,
      access: "full-access",
      shareProviderLogins: true,
    });
  });

  it("disables sharing and clears it when the access choice is below Full access", async () => {
    const boundary = setup({ boxes: [alpha] });
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await userEvent.click(page.getByRole("button", { name: "Connect to Tess" }));
    const shareLogins = page.getByRole("checkbox", {
      name: "Share my provider logins with this sandbox",
    });
    await userEvent.click(shareLogins);
    await expect.element(shareLogins).toBeChecked();
    await page.getByRole("combobox", { name: "What agents here may do in this sandbox" }).click();
    await page.getByRole("option", { name: /^Supervised/ }).click();
    await expect.element(shareLogins).not.toBeChecked();
    await expect.element(shareLogins).toBeDisabled();
    await expect
      .element(page.getByText(/Choose Full access above to share provider logins/))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));

    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-1",
      connect: true,
      access: "approval-required",
      shareProviderLogins: false,
    } satisfies SandboxesAdoptInput);
  });

  it("recovers an existing sandbox link with full access and provider login sharing in one click", async () => {
    const boundary = setup({
      boxes: [alpha],
      links: [activeLink({ access: "auto", providerLoginSync: false, revision: 2 })],
    });
    boundary.adopt.mockResolvedValueOnce(
      AsyncResult.success({
        link: activeLink({ access: "full-access", providerLoginSync: true, revision: 3 }),
      }),
    );
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);
    await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
    await expect.element(page.getByText(/Provider logins stay on this computer/)).toBeVisible();
    await expect.element(page.getByText(/Auto ·/)).toBeVisible();
    const recover = page.getByRole("button", { name: "Share logins & enable delegation" });
    await expect.element(recover).toBeVisible();
    await userEvent.click(recover);

    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-1",
      connect: true,
      access: "full-access",
      shareProviderLogins: true,
    } satisfies SandboxesAdoptInput);
    await expect.element(page.getByText(/Agents here can now delegate work/)).toBeVisible();
  });
});
