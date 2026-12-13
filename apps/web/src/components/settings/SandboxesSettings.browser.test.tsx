import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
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
  it("loads nothing until opened, then lists boxes by identity and refuses removal of an unknown state", async () => {
    const boundary = setup();
    await using _screen = await render(<SandboxesHarness boundary={boundary} />);

    await expect.element(page.getByRole("button", { name: "Show sandboxes" })).toBeVisible();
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
        AsyncResult.failure(Cause.fail(new Error("Provisioning a sandbox failed."))),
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

    await expect.element(page.getByText(/couldn't confirm it was created/)).toBeVisible();
    expect(page.getByRole("dialog").getByRole("alert").element().textContent).toContain(
      "Provisioning a sandbox failed.",
    );
    expect(page.getByText("Provisioning a sandbox failed.").elements()).toHaveLength(1);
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
    await expect.element(page.getByText(/couldn't confirm it was created/)).toBeVisible();
    await userEvent.fill(name, "another-box");
    const alert = page.getByRole("dialog").getByRole("alert");
    expect(alert.elements()).toHaveLength(1);
    expect(alert.element().textContent).toContain("first-box");
    await expect.element(create).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toContain("first-box");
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
        AsyncResult.failure(Cause.fail(new Error("Removing a sandbox failed."))),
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
    expect(page.getByRole("dialog").getByRole("alert").element().textContent).toContain(
      "Removing a sandbox failed.",
    );
    expect(page.getByText("Removing a sandbox failed.").elements()).toHaveLength(1);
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
    await expect.element(page.getByText(/Provider sign-ins stay here/)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-1",
      connect: true,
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

    await expect.element(page.getByText(/You can connect this sandbox later/)).toBeVisible();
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
      .element(page.getByText("Not connected yet. Connect to Tess to finish setup."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Connect to Tess" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Sandbox name"), "fresh-box");
    await userEvent.click(
      page.getByRole("checkbox", { name: "I understand creating this sandbox may incur cost" }),
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Set up Tess on this sandbox" }));
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await expect.element(page.getByText(/Use Connect on its row to finish/)).toBeVisible();
    expect(boundary.provision).toHaveBeenCalledOnce();

    await userEvent.click(page.getByRole("button", { name: "Connect to Tess" }));
    await userEvent.click(page.getByRole("button", { name: "Connect sandbox" }));
    await vi.waitFor(() => expect(boundary.adopt).toHaveBeenCalledOnce());
    expect(boundary.adopt.mock.calls[0]![0].input).toEqual({
      accountId: "123",
      boxId: "box-9",
      connect: true,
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
    await expect.element(page.getByText(/Provider sign-ins stay here/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledTimes(2));
    expect(boundary.provision.mock.calls[1]![0].input.connect).toBe(true);
    await expect
      .element(page.getByText(/This computer can now send work to the sandbox/))
      .toBeVisible();
  });
});
