import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { SETTINGS_SEARCH_ITEMS, type SettingsSearchItem } from "./settingsSearch";
import { studio } from "../desk/experiment";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = vi.hoisted((): { items: ReadonlyArray<SettingsSearchItem> } => ({
  items: [],
}));

async function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM], width = 1280) {
  const { innerWidth, innerHeight } = window;
  await page.viewport(width, 800);
  settingsSearch.items = items;
  return {
    async [Symbol.asyncDispose]() {
      settingsSearch.items = [];
      await page.viewport(innerWidth, innerHeight);
    },
  };
}

vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
  useHasMcpGatewayEnvironment: () => false,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("ignores composing keys in the search", async () => {
  await using _viewport = await setup([THEME_ITEM], 640);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const searchButton = page.getByRole("button", { name: "Search settings" });
  await searchButton.click();
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => search.element().dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await searchButton.click();
  await expect.element(search).toHaveValue("");
});

it("keeps the query after opening a result on a wide layout and clears it when narrowed", async () => {
  const accent: SettingsSearchItem = {
    id: "theme-accent",
    title: "Theme accent",
    to: "/settings/general",
  };
  await using _viewport = await setup([THEME_ITEM, accent]);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");

  await page.getByRole("option", { name: /^Theme\s*Appearance/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme"));
  expect(screen.router?.state.location.pathname).toBe("/settings/appearance");
  await expect.element(search).toHaveValue("theme");

  await page.getByRole("option", { name: /Theme accent/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme-accent"));
  expect(screen.router?.state.location.pathname).toBe("/settings/general");
  await expect.element(search).toHaveValue("theme");

  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeInTheDocument();

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };
  await search.fill("theme");
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Clear settings search" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toHaveFocus();
  expect(documentEscapes).toBe(0);

  await search.fill("theme");
  await page.getByRole("option", { name: /Theme accent/ }).click();
  await page.viewport(640, 800);
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Appearance" })).toBeInTheDocument();
  await page.getByRole("button", { name: "Search settings" }).click();
  await expect.element(search).toHaveValue("");
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).toBeVisible();
});

it("navigates from a section label in the compact search overlay and closes on blank space or Escape", async () => {
  await using _viewport = await setup([THEME_ITEM], 640);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("button", { name: "Search settings" }).click();
  await expect.element(page.getByRole("combobox", { name: "Search settings" })).toHaveFocus();

  await page.getByText("Appearance").click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  await page.getByRole("button", { name: "Search settings" }).click();
  await page.getByRole("heading", { name: "Agents" }).click();
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };
  const searchButton = page.getByRole("button", { name: "Search settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  await searchButton.click();
  await search.fill("theme");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await userEvent.keyboard("{Escape}");
  await expect.element(searchButton).toHaveFocus();
  expect(documentEscapes).toBe(0);

  await page.viewport(1280, 800);
  await search.click();
  await userEvent.keyboard("{Escape}");
  expect(documentEscapes).toBe(1);
});

it.runIf(studio)("puts a matching page first and opens it without an anchor", async () => {
  await using _viewport = await setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
      <div
        data-workspace-area="settings"
        tabIndex={-1}
        role="region"
        aria-label="Settings content"
      />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("appearance");
  await expect
    .element(page.getByRole("option").first())
    .toHaveAccessibleName(/^Appearance\s*Settings page$/);
  await expect.element(page.getByRole("status")).toHaveTextContent("2 settings found");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  expect(screen.router?.state.location.hash).toBe("");
  await expect.element(page.getByRole("region", { name: "Settings content" })).toHaveFocus();
});

it.runIf(studio)("opens a Tess page from search through its landing hash", async () => {
  const memory = SETTINGS_SEARCH_ITEMS.find((item) => item.id === "tess-memory");
  await using _viewport = await setup(memory ? [memory] : []);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("combobox", { name: "Search settings" }).fill("memory");
  await expect
    .element(page.getByRole("option", { name: /Saved memories/ }))
    .toHaveAccessibleName(/Tess · Memory and learning$/);

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/tess"));
  expect(screen.router?.state.location.hash).toBe("tess-memory");
});

it.runIf(studio)(
  "keeps provider setup, limits and connections together above the fold",
  async () => {
    await using _viewport = await setup(SETTINGS_SEARCH_ITEMS, 768);
    await using screen = await render(
      <SidebarProvider defaultOpen>
        <div className="flex h-96">
          <SettingsSidebarNav pathname="/settings/general" />
        </div>
      </SidebarProvider>,
      { router: "/settings/general" },
    );
    const providers = page.getByRole("button", { name: "Providers", exact: true });
    const usage = page.getByRole("button", { name: "Usage limits", exact: true });
    const machines = page.getByRole("button", { name: "Environments", exact: true });
    for (const item of [providers, usage, machines]) {
      await expect.element(item).toBeVisible();
      expect(item.element().getBoundingClientRect().bottom).toBeLessThan(384);
    }
    (providers.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(usage).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/usage"));
    expect(screen.router?.state.location.hash).toBe("limits");
    expect(screen.router?.state.location.state.fromUsageSettings).toBe(true);
  },
);

it.runIf(studio)("goes straight from a limits search to the usage report", async () => {
  await using _viewport = await setup(SETTINGS_SEARCH_ITEMS);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("combobox", { name: "Search settings" }).fill("limits");
  await expect.element(page.getByRole("option").first()).toHaveAccessibleName(/^Usage limits/);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/usage"));
  expect(screen.router?.state.location.hash).toBe("limits");
  expect(screen.router?.state.location.state.fromUsageSettings).toBe(true);
});

it.runIf(studio)("pins Settings search while browsing the bottom of the list", async () => {
  await using _viewport = await setup([THEME_ITEM], 768);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <div className="flex h-96">
        <SettingsSidebarNav pathname="/settings/general" />
      </div>
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  const top = search.element().getBoundingClientRect().top;
  await page.getByRole("button", { name: "About", exact: true }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/about"));
  expect(search.element().getBoundingClientRect().top).toBeCloseTo(top, 0);
});
