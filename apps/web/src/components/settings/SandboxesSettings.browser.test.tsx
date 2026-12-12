import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type SandboxBox,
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

interface SandboxesBoundary {
  readonly data: PrimarySandboxes;
  readonly actions: SandboxesActions;
  readonly provision: ReturnType<typeof makeProvision>;
  readonly remove: ReturnType<typeof makeRemove>;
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

function setup(
  overrides: {
    boxes?: ReadonlyArray<SandboxBox>;
    error?: string | null;
    canProvision?: boolean;
    canRemove?: boolean;
  } = {},
): SandboxesBoundary {
  const provision = makeProvision();
  const remove = makeRemove();
  const refresh = vi.fn();
  return {
    data: {
      environmentId: EnvironmentId.make("primary"),
      boxes: overrides.boxes ?? [alpha, betaUnknown],
      error: overrides.error ?? null,
      isPending: false,
      refresh,
      canProvision: overrides.canProvision ?? true,
      canRemove: overrides.canRemove ?? true,
    },
    actions: { provision, remove },
    provision,
    remove,
    refresh,
  };
}

function SandboxesHarness({ boundary }: { readonly boundary: SandboxesBoundary }) {
  const [opened, setOpened] = useState(false);
  return (
    <SandboxesSettingsView
      opened={opened}
      onOpenedChange={setOpened}
      data={boundary.data}
      actions={boundary.actions}
    />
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
    expect(boundary.provision.mock.calls[0]![0].input).toMatchObject({ name: "fresh-box" });
    expect(boundary.provision.mock.calls[0]![0].input.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-/,
    );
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
    await userEvent.click(page.getByRole("button", { name: "Create sandbox", exact: true }));

    await vi.waitFor(() => expect(boundary.provision).toHaveBeenCalledTimes(2));
    expect(boundary.provision.mock.calls[1]![0].input).toEqual(
      boundary.provision.mock.calls[0]![0].input,
    );
    await userEvent.click(page.getByRole("button", { name: "Create a sandbox" }));
    await expect.element(page.getByPlaceholder("Sandbox name")).toBeVisible();
    expect((page.getByPlaceholder("Sandbox name").element() as HTMLInputElement).value).toBe("");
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
      const boundary = setup({ canProvision: false, canRemove: false });
      await using _screen = await render(<SandboxesHarness boundary={boundary} />);
      await userEvent.click(page.getByRole("button", { name: "Show sandboxes" }));
      await expect.element(page.getByRole("button", { name: "Create a sandbox" })).toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Remove", exact: true }).first())
        .toBeDisabled();
      expect(boundary.provision).not.toHaveBeenCalled();
      expect(boundary.remove).not.toHaveBeenCalled();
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
});
