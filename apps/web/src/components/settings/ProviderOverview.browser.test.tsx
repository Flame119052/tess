import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ProviderOverviewList, useProviderOverviewState } from "./ProviderOverview";
import { buildProviderOverview, type ProviderOverviewAccount } from "./providerOverview.logic";

const mac = EnvironmentId.make("mac");
const dell = EnvironmentId.make("dell");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const overview = buildProviderOverview({
  machines: [
    {
      environmentId: mac,
      label: "Mac",
      connected: true,
      providers: [
        provider({}),
        provider({
          instanceId: claudeId,
          driver: claudeDriver,
          displayName: "Claude (limited t3agent)",
        }),
      ],
      instances: {
        claudeAgent: { driver: claudeDriver, displayName: "Claude (limited t3agent)" },
      },
    },
    {
      environmentId: dell,
      label: "Dell",
      connected: true,
      providers: [
        provider({
          auth: { status: "unauthenticated" },
          message: "Codex CLI is not authenticated.",
        }),
      ],
      instances: {},
    },
  ],
});

function Harness({
  onSelect = () => {},
  onAddProvider = () => {},
  onSyncSignIn = () => {},
}: {
  readonly onAddProvider?: (driver?: ProviderDriverKind) => void;
  readonly onSelect?: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onSyncSignIn?: (account: ProviderOverviewAccount) => void;
}) {
  const state = useProviderOverviewState();
  return (
    <ProviderOverviewList
      state={state}
      overview={overview}
      fallbackEnvironmentId={mac}
      selected={{ environmentId: mac, instanceId: codexId }}
      onSelect={onSelect}
      onAddProvider={onAddProvider}
      canAddProvider
      showUsed={false}
      canSyncSignIn={(account) => account.state === "signedOut"}
      onSyncSignIn={onSyncSignIn}
    />
  );
}

const rowTriggers = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-provider-row-trigger][aria-expanded]"),
];

describe("ProviderOverviewList", () => {
  it("shows one row per provider across machines, naming its one problem", async () => {
    await using screen = await render(<Harness />);

    await expect.element(screen.getByText("Dell: Not signed in")).toBeVisible();
    const rows = rowTriggers(screen.container);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.textContent?.includes("Codex"))).toHaveLength(1);
  });

  it("opens the selected provider and syncs only that machine's account", async () => {
    const onSyncSignIn = vi.fn();
    await using screen = await render(<Harness onSyncSignIn={onSyncSignIn} />);

    await expect.element(screen.getByText("Dell: Not signed in")).toBeVisible();
    expect(rowTriggers(screen.container)[0]?.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Sync sign-in" }));
    expect(onSyncSignIn).toHaveBeenCalledTimes(1);
    expect(onSyncSignIn.mock.calls[0]?.[0]).toMatchObject({
      environmentId: dell,
      instanceId: codexId,
      driver: "codex",
    });
  });

  it("chooses an account on another machine", async () => {
    const onSelect = vi.fn();
    await using screen = await render(<Harness onSelect={onSelect} />);

    await userEvent.click(screen.getByRole("button", { name: /Not authenticated/ }));
    expect(onSelect).toHaveBeenCalledWith(dell, codexId);
  });

  it("shows the legacy limited Claude account as plain Claude, with no made-up permission chip", async () => {
    await using screen = await render(<Harness />);

    await expect.element(screen.getByText("Dell: Not signed in")).toBeVisible();
    const claudeRow = rowTriggers(screen.container)[1]!;
    expect(claudeRow.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(claudeRow);
    expect(claudeRow.getAttribute("aria-expanded")).toBe("true");
    // No session here has been refused provider management, so nothing claims limited access.
    expect(screen.container.textContent).not.toContain("t3agent");
    expect(screen.container.textContent).not.toContain("Limited permissions");
  });

  it("moves between provider rows with arrow keys", async () => {
    await using screen = await render(<Harness />);

    await expect.element(screen.getByText("Dell: Not signed in")).toBeVisible();
    const [codexRow, claudeRow] = rowTriggers(screen.container);
    codexRow!.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(claudeRow);
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(codexRow);
  });

  it("starts setup for the provider picked from search even when it has no default account", async () => {
    const onAddProvider = vi.fn();
    await using screen = await render(<Harness onAddProvider={onAddProvider} />);
    await userEvent.type(screen.getByRole("searchbox", { name: "Search providers" }), "OpenDesign");
    await userEvent.click(screen.getByRole("button", { name: /OpenDesign/ }));
    expect(onAddProvider).toHaveBeenCalledExactlyOnceWith("opendesign");
  });

  it("finds a provider nobody uses and adds it on the selected machine", async () => {
    const onSelect = vi.fn();
    await using screen = await render(<Harness onSelect={onSelect} />);

    await userEvent.type(screen.getByRole("searchbox", { name: "Search providers" }), "devin");
    await userEvent.click(screen.getByRole("button", { name: /Devin/ }));
    expect(onSelect).toHaveBeenCalledWith(mac, ProviderInstanceId.make("devin"));
  });
});
