import {
  defaultInstanceIdForDriver,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { useState } from "react";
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
  onRemoveOnMachine = () => {},
  overview: shownOverview = overview,
  homeRemovedInstanceIds = [],
  homeEnvironmentId = mac,
}: {
  readonly onAddProvider?: (driver?: ProviderDriverKind, environmentId?: EnvironmentId) => void;
  readonly onSelect?: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onSyncSignIn?: (account: ProviderOverviewAccount) => void;
  readonly onRemoveOnMachine?: (
    environmentId: EnvironmentId,
    environmentLabel: string,
    instanceId: ProviderInstanceId,
    displayName: string,
  ) => void;
  readonly overview?: ReturnType<typeof buildProviderOverview>;
  readonly homeRemovedInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly homeEnvironmentId?: EnvironmentId | null;
}) {
  const state = useProviderOverviewState();
  return (
    <ProviderOverviewList
      state={state}
      overview={shownOverview}
      fallbackEnvironmentId={mac}
      homeEnvironmentId={homeEnvironmentId ?? undefined}
      homeRemovedInstanceIds={homeRemovedInstanceIds}
      selected={{ environmentId: mac, instanceId: codexId }}
      onSelect={onSelect}
      onAddProvider={onAddProvider}
      onRemoveOnMachine={onRemoveOnMachine}
      canAddProvider
      showUsed={false}
      canSyncSignIn={(account) => account.state === "signedOut"}
      onSyncSignIn={onSyncSignIn}
    />
  );
}

const rowTriggers = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>(
    "[data-provider-row-trigger]:is([aria-expanded],[data-provider-direct])",
  ),
];

describe("ProviderOverviewList", () => {
  it("leaves turned-off siblings accessible without counting them as accounts that need setup", async () => {
    const paused = ProviderInstanceId.make("paused");
    const accounts = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [
            provider({}),
            provider({ instanceId: claudeId, driver: claudeDriver }),
            provider({
              instanceId: paused,
              driver: claudeDriver,
              displayName: "Paused",
              enabled: false,
            }),
          ],
          instances: { [paused]: { driver: claudeDriver, displayName: "Paused", enabled: false } },
        },
      ],
    });
    await using screen = await render(<Harness overview={accounts} onSelect={vi.fn()} />);
    const row = rowTriggers(screen.container).find((item) => item.textContent?.includes("Claude"))!;
    expect(row.textContent).toContain("Ready");
    expect(row.textContent).not.toContain("1 of 2 ready");
    await userEvent.click(row);
    await expect.element(screen.getByText("Paused", { exact: true })).toBeVisible();
  });

  it("names a provider only another machine has, then adds it here or removes it there", async () => {
    const elsewhere = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [
        { environmentId: mac, label: "Mac", connected: true, providers: [], instances: {} },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({})],
          instances: {},
        },
      ],
    });
    const onSelect = vi.fn();
    const onRemoveOnMachine = vi.fn();
    await using screen = await render(
      <Harness overview={elsewhere} onSelect={onSelect} onRemoveOnMachine={onRemoveOnMachine} />,
    );

    expect(screen.container.textContent).toContain("Only on Dell");
    await userEvent.click(screen.getByRole("button", { name: "Add here" }));
    expect(onSelect).toHaveBeenCalledWith(
      mac,
      defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove there" }));
    expect(onRemoveOnMachine).toHaveBeenCalledWith(dell, "Dell", codexId, "Codex");
  });

  it("adds here through Add provider when the home deleted the default slot", async () => {
    const elsewhere = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [],
          instances: {},
          removedInstanceIds: [codexId],
        },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({})],
          instances: {},
        },
      ],
    });
    const onSelect = vi.fn();
    const onAddProvider = vi.fn();
    await using screen = await render(
      <Harness
        overview={elsewhere}
        homeRemovedInstanceIds={[codexId]}
        onSelect={onSelect}
        onAddProvider={onAddProvider}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add here" }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(onAddProvider).toHaveBeenCalledWith(ProviderDriverKind.make("codex"), mac);
  });

  it("does not guess the home machine while its settings are still loading", async () => {
    const elsewhere = buildProviderOverview({
      machines: [
        { environmentId: mac, label: "Mac", connected: true, providers: [], instances: {} },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({})],
          instances: {},
        },
      ],
    });
    const onSelect = vi.fn();
    const onAddProvider = vi.fn();
    await using screen = await render(
      <Harness
        overview={elsewhere}
        homeEnvironmentId={null}
        onSelect={onSelect}
        onAddProvider={onAddProvider}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add here" }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(onAddProvider).toHaveBeenCalledWith(ProviderDriverKind.make("codex"), undefined);
  });

  it("adds a provider without a default instance on the home machine", async () => {
    const opencode = ProviderInstanceId.make("opendesign");
    const opencodeDriver = ProviderDriverKind.make("opendesign");
    const elsewhere = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [
        { environmentId: mac, label: "Mac", connected: true, providers: [], instances: {} },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({ instanceId: opencode, driver: opencodeDriver })],
          instances: {},
        },
      ],
    });
    const onAddProvider = vi.fn();
    await using screen = await render(
      <Harness overview={elsewhere} onAddProvider={onAddProvider} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add here" }));
    expect(onAddProvider).toHaveBeenCalledWith(opencodeDriver, mac);
  });

  it("offers each account on the other machine when several could be removed", async () => {
    const work = ProviderInstanceId.make("codex_work");
    const personal = ProviderInstanceId.make("codex_personal");
    const elsewhere = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [
        { environmentId: mac, label: "Mac", connected: true, providers: [], instances: {} },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [
            provider({}),
            provider({ instanceId: work, displayName: "Work" }),
            provider({ instanceId: personal, displayName: "Personal" }),
          ],
          instances: {},
        },
      ],
    });
    const onRemoveOnMachine = vi.fn();
    await using screen = await render(
      <Harness overview={elsewhere} onRemoveOnMachine={onRemoveOnMachine} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Remove there" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Remove Personal" }));
    expect(onRemoveOnMachine).toHaveBeenCalledWith(dell, "Dell", personal, "Personal");
  });

  it("shows the ready count and opens the usable account when its siblings need sign-in", async () => {
    const empty = ProviderInstanceId.make("draft");
    const accounts = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [
            provider({}),
            provider({
              instanceId: empty,
              driver: claudeDriver,
              displayName: "A test",
              auth: { status: "unauthenticated" },
            }),
            provider({ instanceId: claudeId, driver: claudeDriver }),
          ],
          instances: { [empty]: { driver: claudeDriver, displayName: "A test", enabled: true } },
        },
      ],
    });
    const onSelect = vi.fn();
    await using screen = await render(<Harness overview={accounts} onSelect={onSelect} />);
    const row = rowTriggers(screen.container).find((item) => item.textContent?.includes("Claude"))!;
    expect(row.textContent).toContain("1 of 2 ready");
    expect(row.textContent).not.toContain("Not signed in");
    await userEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(mac, claudeId);
    await expect.element(screen.getByText("A test", { exact: true })).toBeVisible();
    expect(screen.container.textContent).toContain("Not signed in");
  });

  it("gives an all-ready provider one machine count", async () => {
    const allReady = buildProviderOverview({
      machines: [mac, dell].map((environmentId) => ({
        environmentId,
        label: String(environmentId),
        connected: true,
        providers: [provider({})],
        instances: {},
      })),
    });
    await using screen = await render(<Harness overview={allReady} />);
    expect(screen.container.textContent).toContain("Ready on 2 machines");
  });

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
    expect(onAddProvider).toHaveBeenCalledExactlyOnceWith("opendesign", mac);
  });

  it("shows plain-English sharing status per machine and names which one needs action", async () => {
    const macCodex = ProviderInstanceId.make("codex");
    const macCodexSync = {
      instanceId: macCodex,
      driver: ProviderDriverKind.make("codex"),
      syncEnabled: true,
      support: "synced" as const,
      fullAccessMachines: 1,
    };
    const sharingOverview = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [provider({})],
          instances: {},
          credentialSync: [macCodexSync],
        },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({ auth: { status: "unauthenticated" } })],
          instances: {},
          credentialSync: [macCodexSync],
        },
        {
          environmentId: EnvironmentId.make("vps"),
          label: "VPS",
          connected: true,
          providers: [provider({ installed: false, status: "error" })],
          instances: { codex: { driver: ProviderDriverKind.make("codex") } },
          credentialSync: [macCodexSync],
        },
      ],
    });
    await using screen = await render(<Harness overview={sharingOverview} />);

    await expect.element(screen.getByText("Ready to share")).toBeVisible();
    await expect.element(screen.getByText("Needs sign-in")).toBeVisible();
    await expect.element(screen.getByText("Missing CLI")).toBeVisible();
    await expect
      .element(screen.getByText("Install this provider on VPS, then sync the sign-in from Mac."))
      .toBeVisible();
  });

  it("gives a signed-out account a single status in the selected machine", async () => {
    const driver = ProviderDriverKind.make("codex");
    const account = ProviderInstanceId.make("work");
    const single = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [
            provider({}),
            provider({
              instanceId: account,
              displayName: "Work",
              auth: { status: "unauthenticated" },
            }),
          ],
          instances: { [account]: { driver, enabled: true, displayName: "Work" } },
          credentialSync: [
            {
              instanceId: account,
              driver,
              syncEnabled: true,
              support: "synced",
              fullAccessMachines: 1,
            },
          ],
        },
      ],
    });
    await using screen = await render(<Harness overview={single} />);
    await expect.element(screen.getByRole("button", { name: /Work.*Not signed in/ })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Needs sign-in");
    await expect.element(screen.getByRole("button", { name: "Sync sign-in" })).toBeVisible();
  });

  it("opens a single local account directly without prompting an authenticated user to sign in again", async () => {
    const driver = ProviderDriverKind.make("devin");
    const instanceId = ProviderInstanceId.make("devin");
    const sharingOverview = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [
            provider({}),
            provider({
              instanceId,
              driver,
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
            }),
          ],
          instances: { devin: { driver, enabled: true } },
          credentialSync: [
            {
              instanceId: codexId,
              driver: ProviderDriverKind.make("codex"),
              syncEnabled: false,
              support: "synced",
              fullAccessMachines: 0,
            },
            {
              instanceId,
              driver,
              syncEnabled: true,
              support: "sign-in-here",
              signInReason: "Devin keeps its login on this machine.",
              fullAccessMachines: 0,
            },
          ],
        },
      ],
    });
    await using screen = await render(<Harness overview={sharingOverview} />);

    for (const label of [/Codex/, /Devin/]) {
      await expect
        .element(screen.getByRole("button", { name: label }))
        .toHaveAttribute("data-provider-direct");
    }
    expect(screen.container.textContent).not.toContain("Needs local sign-in");
  });

  it("lists providers in use first and folds turned-off ones under one heading", async () => {
    const turnedOffOverview = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [
            provider({ instanceId: claudeId, driver: claudeDriver, enabled: false }),
            provider({}),
          ],
          instances: { claudeAgent: { driver: claudeDriver, enabled: false } },
        },
      ],
    });
    await using screen = await render(<Harness overview={turnedOffOverview} />);

    const heading = screen.getByRole("button", { name: "Turned off (1)" });
    await expect.element(heading).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("Claude");
    await userEvent.click(heading);
    await expect.element(heading).toHaveAttribute("aria-expanded", "true");
    const [first, , third] = rowTriggers(screen.container);
    expect(first?.textContent).toContain("Codex");
    expect(third?.textContent).toContain("Claude");
    expect(first?.getAttribute("aria-current")).toBe("true");
    expect(first?.hasAttribute("aria-expanded")).toBe(false);
    expect(third?.hasAttribute("aria-expanded")).toBe(false);
  });

  it("names no machine inside a provider when only one machine is shown", async () => {
    const single = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [provider({ auth: { status: "unauthenticated" } })],
          instances: {},
        },
      ],
    });
    const onSyncSignIn = vi.fn();
    await using screen = await render(<Harness overview={single} onSyncSignIn={onSyncSignIn} />);
    await expect.element(screen.getByText("Not signed in", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Mac");
    expect(screen.container.textContent).not.toContain("Not authenticated");
    await userEvent.click(screen.getByRole("button", { name: "Sync sign-in" }));
    expect(onSyncSignIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId: mac, instanceId: codexId }),
    );
  });

  it("opens a provider's settings with one click on the machine already shown", async () => {
    const onSelect = vi.fn();
    await using screen = await render(<Harness onSelect={onSelect} />);

    await expect.element(screen.getByText("Dell: Not signed in")).toBeVisible();
    await userEvent.click(rowTriggers(screen.container)[1]!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(mac, claudeId);
  });

  it("folds the provider left behind when another one is opened", async () => {
    function Switching() {
      const state = useProviderOverviewState();
      const [selected, setSelected] = useState({ environmentId: mac, instanceId: codexId });
      return (
        <ProviderOverviewList
          state={state}
          overview={overview}
          fallbackEnvironmentId={mac}
          homeEnvironmentId={mac}
          selected={selected}
          onSelect={(environmentId, instanceId) => setSelected({ environmentId, instanceId })}
          onAddProvider={() => {}}
          onRemoveOnMachine={() => {}}
          canAddProvider
          showUsed={false}
          canSyncSignIn={() => false}
          onSyncSignIn={() => {}}
        />
      );
    }
    await using screen = await render(<Switching />);

    const [codexRow, claudeRow] = rowTriggers(screen.container);
    await userEvent.click(claudeRow!);
    await userEvent.click(codexRow!);
    await expect.element(codexRow!).toHaveAttribute("aria-expanded", "true");
    expect(claudeRow!.getAttribute("aria-expanded")).toBe("false");
  });

  it("only expands a provider that is missing from the machine shown", async () => {
    const onSelect = vi.fn();
    const elsewhere = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [provider({})],
          instances: {},
        },
        {
          environmentId: dell,
          label: "Dell",
          connected: true,
          providers: [provider({}), provider({ instanceId: claudeId, driver: claudeDriver })],
          instances: {},
        },
      ],
    });
    await using screen = await render(<Harness onSelect={onSelect} overview={elsewhere} />);

    const claudeRow = rowTriggers(screen.container)[1]!;
    await userEvent.click(claudeRow);
    expect(claudeRow.getAttribute("aria-expanded")).toBe("true");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("finds a provider nobody uses and adds it on the selected machine", async () => {
    const onSelect = vi.fn();
    await using screen = await render(<Harness onSelect={onSelect} />);

    await userEvent.type(screen.getByRole("searchbox", { name: "Search providers" }), "devin");
    await userEvent.click(screen.getByRole("button", { name: /Devin/ }));
    expect(onSelect).toHaveBeenCalledWith(mac, ProviderInstanceId.make("devin"));
  });
});

describe("ProviderOverviewList links", () => {
  it("jumps from a provider to its usage limits and to provider sign-ins", async () => {
    const withUsage = buildProviderOverview({
      machines: [
        {
          environmentId: mac,
          label: "Mac",
          connected: true,
          providers: [provider({}), provider({ instanceId: ProviderInstanceId.make("work") })],
          instances: {},
        },
      ],
      usage: new Map([
        [ProviderDriverKind.make("codex"), [{ label: "Weekly", remainingPercent: 64 }]],
      ]),
    });
    await using screen = await render(<Harness overview={withUsage} />);
    const usage = screen.getByRole("link", { name: /64% left/ });
    await expect.element(usage).toBeVisible();
    expect(usage.element().getAttribute("href")).toBe("/usage#usage-codex");
    // The link sits beside the row trigger, never inside it.
    expect(usage.element().closest("button")).toBeNull();

    // The selected account's provider opens on its own.
    await expect.element(screen.getByRole("link", { name: "Provider sign-ins" })).toBeVisible();
    const hrefs = [...screen.container.querySelectorAll("a")].map((link) =>
      link.getAttribute("href"),
    );
    expect(hrefs).toContain("/settings/connections#provider-sign-ins");
    expect(hrefs.filter((href) => href === "/usage#usage-codex")).toHaveLength(2);
  });
});
