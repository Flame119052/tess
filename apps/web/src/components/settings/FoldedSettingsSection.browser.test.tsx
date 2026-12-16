import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { FoldedSettingsSection } from "./FoldedSettingsSection";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.searchTargetId,
    ),
}));

function setSearchTarget(id: string | null) {
  state.searchTargetId = id;
  for (const listener of state.listeners) listener();
}

describe("FoldedSettingsSection", () => {
  it("keeps a short client count readable alongside wide actions on a narrow page", async () => {
    await using screen = await render(
      <div style={{ width: 418 }}>
        <FoldedSettingsSection
          id="authorized-clients"
          title="Authorized clients"
          summary="1 client"
          control={<div style={{ width: 198 }}>Revoke others · Create link</div>}
        >
          <div>Clients</div>
        </FoldedSettingsSection>
      </div>,
    );
    const count = screen.getByText("1 client").element();
    expect(count.clientWidth).toBeGreaterThan(0);
    expect(count.clientWidth).toBeGreaterThanOrEqual(count.scrollWidth);
  });

  it("reopens on a repeat jump after the user folded it", async () => {
    setSearchTarget(null);
    await using screen = await render(
      <FoldedSettingsSection id="advanced" title="Advanced">
        <div>Folded body</div>
      </FoldedSettingsSection>,
    );
    const trigger = screen.getByRole("button", { name: "Advanced" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await act(() => setSearchTarget(null));

    await trigger.click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  });
});
