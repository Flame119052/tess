import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render, type Screen } from "../../../test/render";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  update: vi.fn(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({
    title,
    description,
    control,
    children,
  }: {
    readonly title: ReactNode;
    readonly description?: ReactNode;
    readonly control?: ReactNode;
    readonly children?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));

import { LoadGuardSettingsRow } from "./LoadGuardSettings";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    loadGuard: { ...DEFAULT_SERVER_SETTINGS.loadGuard },
  };
  state.update.mockReset();
}

const panel = () => <LoadGuardSettingsRow />;
const saves = () => state.update.mock.calls.map(([patch]) => patch.loadGuard);
const threshold = (screen: Screen, name: string) => screen.getByLabelText(name);

it("shows the scope and one switch and threshold for every criterion", async () => {
  setup();
  await using screen = await render(panel());
  await expect
    .element(screen.getByRole("combobox", { name: "What waits" }))
    .toHaveTextContent("Only work an agent started");
  await expect
    .element(screen.getByRole("combobox", { name: "When to wait" }))
    .toHaveTextContent("When it is struggling");
  await expect
    .element(screen.getByRole("switch", { name: "Queue while this machine is busy" }))
    .toBeChecked();
  await expect
    .element(screen.getByRole("switch", { name: "Wait when memory is low" }))
    .toBeChecked();
  await expect
    .element(screen.getByRole("switch", { name: "Wait when the processor is busy" }))
    .toBeChecked();
  await expect
    .element(screen.getByRole("switch", { name: "Wait when disk space is low" }))
    .toBeChecked();
  await expect.element(threshold(screen, "Memory free threshold in percent")).toHaveValue(10);
  await expect.element(threshold(screen, "Processor load per core threshold")).toHaveValue(4);
  await expect.element(threshold(screen, "Disk free threshold in GiB")).toHaveValue(8);
});

it("switches each criterion off on its own", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(screen.getByRole("switch", { name: "Queue while this machine is busy" }));
  expect(saves()).toEqual([{ enabled: false }]);
  state.update.mockReset();
  await userEvent.click(screen.getByRole("switch", { name: "Wait when disk space is low" }));
  expect(saves()).toEqual([{ diskEnabled: false }]);
  state.update.mockReset();
  await userEvent.click(screen.getByRole("switch", { name: "Wait when the processor is busy" }));
  expect(saves()).toEqual([{ cpuEnabled: false }]);
  state.update.mockReset();
  await userEvent.click(screen.getByRole("switch", { name: "Wait when memory is low" }));
  expect(saves()).toEqual([{ memoryEnabled: false }]);
});

it("saves a threshold on Enter and discards one outside its range", async () => {
  setup();
  await using screen = await render(panel());
  const disk = threshold(screen, "Disk free threshold in GiB");
  await userEvent.fill(disk, "4");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ diskFreeGiB: 4 }]);

  state.update.mockReset();
  await userEvent.fill(threshold(screen, "Memory free threshold in percent"), "-1");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([]);
  await expect.element(threshold(screen, "Memory free threshold in percent")).toHaveValue(10);
});

it("changes what the guard covers from the scope menu", async () => {
  setup();
  await using screen = await render(panel());
  await screen.getByRole("combobox", { name: "What waits" }).click();
  await page.getByRole("option", { name: "All threads" }).click();
  expect(saves()).toEqual([{ scope: "all" }]);
});

it("changes how busy the machine must be from its menu", async () => {
  setup();
  await using screen = await render(panel());
  await screen.getByRole("combobox", { name: "When to wait" }).click();
  await page.getByRole("option", { name: "As soon as it is busy" }).click();
  expect(saves()).toEqual([{ pauseAt: "elevated" }]);
});

it("promises only agent-started work waits once that scope is chosen", async () => {
  setup();
  // The default already promises this; start from "all" to show the contrast.
  state.settings = {
    ...state.settings,
    loadGuard: { ...state.settings.loadGuard, scope: "all" },
  };
  await using screen = await render(panel());
  await expect.element(screen.getByText(/Every thread waits/)).toBeVisible();
  await expect
    .element(screen.getByText(/Swap, event-loop stalls and disk I\/O always count/))
    .toBeVisible();
  state.settings = {
    ...state.settings,
    loadGuard: { ...state.settings.loadGuard, scope: "agentStarted" },
  };
  await screen.rerender(panel());
  await expect.element(screen.getByText(/Turns you start yourself always start/)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Every thread waits");
});

it("keeps helpers off this machine unless asked, and caps how many run here", async () => {
  setup();
  await using screen = await render(panel());
  await screen.getByRole("combobox", { name: "Helpers here" }).click();
  await page.getByRole("option", { name: "Only when a task names it" }).click();
  expect(saves()).toEqual([{ helpersHere: "whenAsked" }]);

  state.update.mockReset();
  await expect.element(threshold(screen, "Most helpers at once")).toHaveValue(0);
  await userEvent.fill(threshold(screen, "Most helpers at once"), "3");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ maxHelpers: 3 }]);
});
