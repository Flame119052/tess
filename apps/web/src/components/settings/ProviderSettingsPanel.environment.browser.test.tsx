import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  providerAuthQuery: null as unknown,
  providerAuth: null as ProviderAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageProviders: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  updateProvider: vi.fn(),
  syncAll: vi.fn(),
  syncStatus: [] as import("@t3tools/contracts").ProviderCredentialSyncStatusItem[],
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  toggleFavorite: vi.fn(),
  mutateProviderInstance: vi.fn(),
  describeProviderLifecycle: vi.fn(),
  removeProviderLifecycle: vi.fn(),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  removeFromLinked: vi.fn(),
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useProviderCredentialSyncStatus: () => state.syncStatus,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;
  const config = Atom.make(null);
  const providerAuth = Atom.make(null);
  state.providerAuthQuery = providerAuth;
  const commandLabels = {
    refreshProviders: "refresh",
    updateProvider: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
  } as const;
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      configValueAtom: (() => config) as never,
      providerAuthState: (() => providerAuth) as never,
      providersValueAtom: (() => providers) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    command.label === "environment-data:provider-sync:sync-now"
      ? state.syncAll
      : command.label === "environment-data:provider-sync:remove"
        ? state.removeFromLinked
        : command.label === "environment-data:provider:lifecycle-describe"
          ? state.describeProviderLifecycle
          : command.label === "environment-data:provider:lifecycle-remove"
            ? state.removeProviderLifecycle
            : ({
                refresh: state.refresh,
                update: state.updateProvider,
                uninstall: state.uninstall,
                "accept-url-auth": state.acceptUrlAuth,
              }[command.label ?? ""] ?? vi.fn())) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = { dialogs: { confirm: state.confirm } };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.providerAuthQuery ? state.providerAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  useToggleEnvironmentModelFavorite: (() => state.toggleFavorite) as never,
  usePersistEnvironmentProviderInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateProviderInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "providers:manage"
      ? state.canManageProviders
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageProviderSettings"), async (original) => ({
  ...(await original()),
  UsageProviderSettings: (() => null) as never,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => ({
  ...(await original()),
  ProviderUpdatesAction: (() => null) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { providerManualRefreshStampAtom } from "../../state/server";
import { toastManager } from "../ui/toast";
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "chosen", name: "Chosen", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  act(async () => appAtomRegistry.set(state.providers, providers));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly targetInstanceId?: ProviderInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers">
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          {...(options?.targetInstanceId === undefined
            ? {}
            : { targetInstanceId: options.targetInstanceId })}
        />
      </div>
    </RegistryContext.Provider>
  );
}

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.syncStatus = [];
  state.canManageProviders = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.providerAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  state.toggleFavorite.mockReset();
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.describeProviderLifecycle.mockReset().mockResolvedValue(
    AsyncResult.success({
      instanceId: customId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      signedIn: false,
      canUninstall: false,
      sharedLogin: [],
      sharedRuntime: [],
      linkedRemoval: "not-supported",
      linkedMachines: [],
    }),
  );
  state.removeProviderLifecycle.mockReset().mockResolvedValue(
    AsyncResult.success({
      instanceId: customId,
      local: {
        removedFromSettings: true,
        signedOut: false,
        uninstalled: false,
        deletedLocalData: false,
        steps: [],
      },
      linkedMachines: [],
    }),
  );
  state.confirm.mockReset().mockResolvedValue(false);
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateProvider.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  await setProviders([]);
}

describe("EnvironmentProviderSettings routing", () => {
  it("shows the receiving controls for a worker with a pinned home", async () => {
    await setup();
    const home = EnvironmentId.make("selected-home");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      homeEnvironmentIds: [home],
      providerSignInSource: { mode: "home", environmentId: home },
      providerInstances: { [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true } },
    };
    await setProviders([provider()]);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(screen.getByRole("switch", { name: /Receive .* sign-in/i })).toBeChecked();
    await expect.element(screen.getByRole("button", { name: "Sync sign-in" })).toBeEnabled();
    expect(screen.getByText("Share this account").query()).toBeNull();
  });

  it("explains a worker with receiving off without tempting an outgoing push", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      homeEnvironmentIds: [EnvironmentId.make("selected-home")],
      providerSignInSource: { mode: "off" },
      providerInstances: { [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true } },
    };
    await setProviders([provider()]);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    expect(screen.container.textContent).toContain("Automatic sign-ins are off on this machine.");
    await expect.element(screen.getByRole("button", { name: "Manage sign-ins" })).toBeEnabled();
    expect(screen.getByText("Share this account").query()).toBeNull();
    expect(screen.getByRole("button", { name: "Sync sign-in" }).query()).toBeNull();
  });

  it.each([
    {
      enabled: false,
      installed: true,
      status: "unauthenticated",
      expected: "Turn on Codex to start sharing its sign-in.",
    },
    {
      enabled: true,
      installed: true,
      status: "unauthenticated",
      expected: "Sign in to Codex on this machine to start sharing.",
    },
    {
      enabled: true,
      installed: false,
      status: "unknown",
      expected: "Install Codex on this machine, then sign in.",
    },
    {
      enabled: true,
      installed: true,
      status: "unknown",
      expected: "Check your Codex sign-in on this machine, then try again.",
    },
  ] as const)(
    "explains the missing local step when saving sharing ($status, enabled $enabled, installed $installed)",
    async ({ enabled, installed, status, expected }) => {
      await setup();
      using notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
      const instance = {
        driver: ProviderDriverKind.make("codex"),
        enabled,
        syncToLinkedMachines: false,
      };
      state.settings = { ...DEFAULT_UNIFIED_SETTINGS, providerInstances: { [codexId]: instance } };
      state.mutateProviderInstance.mockResolvedValue(
        AsyncResult.success({
          providerInstances: { [codexId]: { ...instance, syncToLinkedMachines: true } },
        }),
      );
      await setProviders([{ ...provider(), enabled, installed, auth: { status } }]);
      await using screen = await render(panel({ targetInstanceId: codexId }));
      await userEvent.click(
        screen.getByRole("switch", { name: /Sync .* sign-in to linked machines/i }),
      );
      expect(state.mutateProviderInstance).toHaveBeenCalled();
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "info",
              title: "Account sharing saved",
              description: expected,
            }),
          ),
        { timeout: 2000 },
      );
    },
  );
  it("never sends every account when enabling sign-in sharing for one provider", async () => {
    await setup();
    state.syncAll.mockClear();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          syncToLinkedMachines: false,
        },
      },
    };
    await setProviders([provider()]);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await userEvent.click(
      screen.getByRole("switch", { name: /Sync .* sign-in to linked machines/i }),
    );
    expect(state.mutateProviderInstance).toHaveBeenCalled();
    expect(state.syncAll).not.toHaveBeenCalled();
  });
  it("keeps a ready Devin account's optional API key under Change sign-in", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("devin");
    const driver = ProviderDriverKind.make("devin");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    await setProviders([{ ...provider(), instanceId, driver, displayName: "Devin" }]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));
    expect(screen.container.querySelector('input[placeholder="Paste API key"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Change sign-in/ }));
    await expect.element(screen.getByPlaceholder("Paste API key")).toBeVisible();
  });

  it("shows the account setup step once and keeps the original CLI message under Details", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("qoder");
    const driver = ProviderDriverKind.make("qoder");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    const message = "Qoder CLI is installed but not signed in. Run qodercli login.";
    await setProviders([
      {
        ...provider(),
        driver,
        instanceId,
        displayName: "Qoder",
        auth: { status: "unauthenticated" },
        status: "error",
        message,
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));
    const detail = screen.container.querySelector<HTMLElement>("[data-provider-detail]")!;
    expect(detail.innerText).toContain('Run "qodercli login" on Remote device');
    expect(detail.innerText).not.toContain(message);
    await userEvent.click(screen.getByText("Details", { exact: true }));
    expect(detail.innerText).toContain(message);
  });

  it("puts automatic install and sign-in before manual instructions on a worker", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("qoder");
    const driver = ProviderDriverKind.make("qoder");
    const home = EnvironmentId.make("studio");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      homeEnvironmentIds: [home],
      providerSignInSource: { mode: "home", environmentId: home },
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    state.syncStatus = [
      { instanceId, driver, fullAccessMachines: 0, syncEnabled: true, support: "synced" },
    ];
    await setProviders([
      {
        ...provider(),
        driver,
        instanceId,
        displayName: "Qoder",
        installed: false,
        auth: { status: "unknown" },
        status: "error",
        message: "Qoder CLI is missing.",
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));
    const detail = screen.container.querySelector<HTMLElement>("[data-provider-detail]")!;
    await expect.element(screen.getByRole("button", { name: "Install and sync" })).toBeEnabled();
    expect(detail.innerText).not.toContain("qodercli login");
    expect(detail.innerText.indexOf("Install and sync")).toBeLessThan(
      detail.innerText.indexOf("Display name"),
    );
    await userEvent.click(screen.getByText("Set up manually", { exact: true }));
    expect(detail.innerText).toContain("qodercli login");
  });

  it("explains that a Qoder CLI login stays here, even with account sharing enabled", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("qoder");
    const driver = ProviderDriverKind.make("qoder");
    state.syncStatus = [
      { instanceId, driver, fullAccessMachines: 1, syncEnabled: true, support: "synced" },
    ];
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver,
        displayName: "Qoder",
        status: "ready",
        auth: { status: "authenticated" },
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));
    expect(screen.container.textContent).toContain(
      "Only a Qoder personal access token can be shared.",
    );
    expect(screen.container.textContent).not.toContain("Share this account");
  });

  it("does not offer to remove or copy a local-only account, and tucks away the optional token after login", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("qoder");
    const driver = ProviderDriverKind.make("qoder");
    state.syncStatus = [
      { instanceId, driver, fullAccessMachines: 1, syncEnabled: true, support: "sign-in-here" },
    ];
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver,
        displayName: "Qoder",
        enabled: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));
    expect(screen.container.textContent).toContain("Local sign-in");
    expect(screen.container.textContent).not.toContain("Remove copies from linked machines");
    expect(screen.container.textContent).not.toContain("Share this account");
    expect(screen.container.textContent).toContain("Change sign-in");
    expect(screen.container.querySelector('input[placeholder="Paste token"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Change sign-in/ }));
    await expect.element(screen.getByPlaceholder("Paste token")).toBeVisible();
  });

  it("opens a ready account before a disabled default provider unless explicitly selected", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("qoder");
    const driver = ProviderDriverKind.make("qoder");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        [instanceId]: { driver, enabled: true },
      },
    };
    await setProviders([
      { ...provider(), instanceId: codexId, enabled: false, status: "disabled" },
      { ...provider(), instanceId, driver, displayName: "Qoder", enabled: true, status: "ready" },
    ]);
    const navigator = (targetInstanceId?: ProviderInstanceId) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          renderNavigator={() => null}
          onSelectInstance={vi.fn()}
          targetInstanceId={targetInstanceId}
        />
      </RegistryContext.Provider>
    );
    await using screen = await render(navigator());
    await expect.element(screen.getByRole("switch", { name: "Enable Qoder" })).toBeInTheDocument();
    await screen.rerender(navigator(codexId));
    await expect.element(screen.getByRole("switch", { name: "Enable Codex" })).toBeInTheDocument();
  });

  it("offers a single Add provider action beside the list", async () => {
    await setup();
    await setProviders([provider()]);
    await using screen = await render(panel());
    await expect
      .element(screen.getByRole("button", { name: "Add provider", exact: true }))
      .toBeVisible();
  });

  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await expect
      .element(page.getByText("This provider instance is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("turns the open provider off from its own settings", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using screen = await render(panel({ targetInstanceId: customId }));
    await expect.element(page.getByRole("switch", { name: "Enable Work" }).first()).toBeVisible();
    const detailSwitch = screen.container.querySelector<HTMLElement>(
      '[data-provider-detail] [role="switch"][aria-label="Enable Work"]',
    );
    expect(detailSwitch).not.toBeNull();
    await userEvent.click(detailSwitch!);

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("offers the switch, not a second enable button, for a provider that installs itself", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: false,
        status: "disabled",
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(page.getByRole("region", { name: "Antigravity setup" }))
      .toBeInTheDocument();
    expect(
      screen.container.querySelector(
        '[data-provider-detail] [role="switch"][aria-label="Enable Antigravity"]',
      ),
    ).not.toBeNull();
    expect(page.getByRole("button", { name: "Enable Antigravity" }).elements()).toHaveLength(0);
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    await expect
      .element(page.getByRole("switch", { name: "Enable Antigravity" }).first())
      .toBeVisible();

    expect(page.getByRole("switch", { name: "Enable Antigravity" }).elements()).toHaveLength(1);
  });

  it("lets a signed-out managed Codex account switch to the existing CLI", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.providerAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setProviders([
      {
        ...provider(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use existing CLI" }).element());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "existing" },
        },
      },
      {},
    );
  });

  it("explains how to sign in to a provider without in-app install or sign-in", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("opencode");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("opencode"),
        installed: false,
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: false, canInstall: false },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(
        page.getByText(/Install OpenCode on Remote device and run "opencode auth login" there\./),
      )
      .toBeVisible();
    expect(page.getByRole("button", { name: "Sign in" }).elements()).toHaveLength(0);
  });

  it("names the OpenDesign API key field and machine for OpenDesign", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("opendesign");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("opendesign"), enabled: true },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("opendesign"),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: false, canInstall: false },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(
        page.getByText(
          /Enter your OpenDesign Go API key under Runtime on Remote device\. OpenCode must also be installed there\./,
        ),
      )
      .toBeVisible();
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  const chooseAction = async (name: string | RegExp) => {
    await userEvent.click(page.getByRole("button", { name: /More actions for/ }));
    await userEvent.click(page.getByRole("menuitem", { name }));
  };

  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await userEvent.click(page.getByRole("button", { name: /More actions for/ }));
    await expect
      .element(page.getByRole("menuitem", { name: "Remove from Remote device…" }))
      .toBeVisible();
  });

  it("deletes a custom instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await chooseAction("Remove from Remote device…");

    expect(state.removeProviderLifecycle).not.toHaveBeenCalled();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Remove Codex from Remote device?")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Remove provider" }));
    await vi.waitFor(() =>
      expect(state.removeProviderLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ input: { instanceId: customId } }),
      ),
    );
  });
  it("offers sign-out and uninstall, and sends both when checked", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    state.describeProviderLifecycle.mockResolvedValue(
      AsyncResult.success({
        instanceId: customId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        signedIn: true,
        canUninstall: true,
        sharedLogin: [],
        sharedRuntime: [],
        linkedRemoval: "not-supported",
        linkedMachines: [],
      }),
    );
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await chooseAction("Remove from Remote device…");
    const dialog = page.getByRole("dialog");
    const boxes = dialog.getByRole("checkbox");
    await expect.element(boxes.nth(0)).not.toBeChecked();
    await expect.element(boxes.nth(1)).not.toBeChecked();
    await userEvent.click(boxes.nth(0));
    await userEvent.click(boxes.nth(1));
    await userEvent.click(dialog.getByRole("button", { name: "Remove provider" }));
    await vi.waitFor(() =>
      expect(state.removeProviderLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { instanceId: customId, signOut: true, uninstall: true },
        }),
      ),
    );
  });

  it("keeps uninstall off while another instance runs the same Codex runtime", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Personal",
        },
      },
    };
    state.describeProviderLifecycle.mockResolvedValue(
      AsyncResult.success({
        instanceId: customId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        signedIn: false,
        canUninstall: true,
        sharedLogin: [],
        sharedRuntime: [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            displayName: "Personal",
          },
        ],
        linkedRemoval: "not-supported",
        linkedMachines: [],
      }),
    );
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await chooseAction("Remove from Remote device…");
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/is also used by: Personal/)).toBeVisible();
    await expect.element(dialog.getByRole("checkbox")).toBeDisabled();
  });

  it.each([true, false])(
    "leaves a removed account only when it is still selected (%s)",
    async (stillSelected) => {
      await setup();
      const driver = ProviderDriverKind.make("codex");
      state.settings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: {
          [customId]: { driver, enabled: true, displayName: "Work" },
          [codexId]: { driver, enabled: true },
        },
      };
      await setProviders([
        provider(),
        { ...provider(), instanceId: customId, displayName: "Work" },
      ]);
      const select = vi.fn();
      const renderAccount = (targetInstanceId: ProviderInstanceId) => (
        <RegistryContext.Provider value={appAtomRegistry}>
          <EnvironmentProviderSettings
            environmentId={environmentId}
            environmentLabel="Remote device"
            renderNavigator={() => null}
            targetInstanceId={targetInstanceId}
            onSelectInstance={select}
          />
        </RegistryContext.Provider>
      );
      const saved = Promise.withResolvers<unknown>();
      state.removeProviderLifecycle.mockReturnValue(saved.promise);
      await using screen = await render(renderAccount(customId));
      await chooseAction("Remove from Remote device…");
      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByText("Remove Work from Remote device?")).toBeVisible();
      await userEvent.click(dialog.getByRole("button", { name: "Remove provider" }));
      await vi.waitFor(() => expect(state.removeProviderLifecycle).toHaveBeenCalled());
      if (!stillSelected) await screen.rerender(renderAccount(codexId));
      expect(select).not.toHaveBeenCalled();
      await act(async () => {
        saved.resolve(
          AsyncResult.success({
            instanceId: customId,
            local: {
              removedFromSettings: true,
              signedOut: false,
              uninstalled: false,
              deletedLocalData: false,
              steps: [],
            },
            linkedMachines: [],
          }),
        );
        await saved.promise;
      });
      if (stillSelected) expect(select).toHaveBeenCalledExactlyOnceWith(null);
      else expect(select).not.toHaveBeenCalled();
    },
  );

  it("names the machine when removing an added account", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await chooseAction("Remove from Remote device…");
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Remove Work from Remote device?")).toBeVisible();
    expect(state.removeProviderLifecycle).not.toHaveBeenCalled();
  });

  it("offers removal for a built-in provider and keeps the switch as turn-off", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    // The sidebar row and the detail header carry the same switch.
    const detailSwitch = page.getByRole("switch", { name: "Enable Codex" }).last();
    await expect.element(detailSwitch).toBeVisible();
    await expect.element(page.getByRole("button", { name: /More actions for/ })).toBeVisible();
    expect(page.getByRole("button", { name: "Turn off", exact: true }).elements()).toHaveLength(0);
    await userEvent.click(detailSwitch);
    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      {},
    );
  });

  it.each([false, true])(
    "names the signed-in account once and keeps its plan (can install: %s)",
    async (canInstall) => {
      await setup();
      const id = canInstall ? "codex" : "claudeAgent";
      const instanceId = ProviderInstanceId.make(id);
      const driver = ProviderDriverKind.make(id);
      state.settings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: { [instanceId]: { driver, enabled: true } },
      };
      await setProviders([
        {
          ...provider(),
          instanceId,
          driver,
          auth: { status: "authenticated", email: "person@example.com", label: "My plan" },
          setup: { canAuthenticate: true, canInstall },
        },
      ]);
      await using screen = await render(panel({ targetInstanceId: instanceId }));
      await expect.element(screen.getByText("Account", { exact: true })).toBeVisible();
      expect(screen.container.textContent).not.toContain("Authenticated as");
      expect(screen.container.textContent?.match(/Signed in as/g)).toHaveLength(1);
      expect(screen.container.querySelector("[data-provider-detail]")?.textContent).toContain(
        "My plan",
      );
    },
  );

  it("asks before taking copied sign-ins back from other machines", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    state.syncStatus = [
      { instanceId, driver, fullAccessMachines: 2, syncEnabled: true, support: "synced" },
    ];
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    };
    state.removeFromLinked.mockReset();
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    await chooseAction("Remove copies from linked machines…");
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    expect(state.confirm.mock.calls[0]?.[0]).toContain("Remote device copied");
    expect(state.removeFromLinked).not.toHaveBeenCalled();
  });

  it("records the latest server checkedAt on refresh completion after a concurrent provider push", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent provider push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setProviders([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(providerManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});
