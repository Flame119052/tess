import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type ComputerUseMode,
  type DesktopSnapShotSetupAction,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon, MonitorIcon, MousePointerIcon } from "lucide-react";
import { useContext, useState, type ReactNode } from "react";

import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { getDesktopSnapShotBridge } from "../../lib/desktopSnapShot";
import { cn, isMacPlatform } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { computerUseEnvironment } from "../../state/computerUse";
import { desktopSnapShotAtom, refreshDesktopSnapShotState } from "../../state/desktopSnapShot";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope } from "../../state/session";
import { previewScreenControlGlow } from "../desktop/DesktopPresenceCoordinator";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsAppPicker } from "./SettingsAppPicker";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

/** Apps most people want shut out first, offered as one tap each. */
const SUGGESTED_BLOCKED_APPS = ["Passwords", "Keychain Access", "1Password", "Bitwarden"] as const;

export function ComputerUseSettingsPage() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const apps = usePrimarySettings((settings) => settings.tessComputerUseBlockedApps) ?? [];
  const offeredSuggestions = SUGGESTED_BLOCKED_APPS.filter((app) => !apps.includes(app));
  const update = useUpdatePrimarySettings();
  const modeControls = useComputerUseModeControls(environmentId);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const stopShortcut = isMacPlatform(navigator.platform) ? "⌘⇧Esc" : "Ctrl+Shift+Esc";

  const stop = async () => {
    if (!environmentId) return;
    setBusy(true);
    try {
      const result = await runAtomCommand(appAtomRegistry, computerUseEnvironment.stopAll, {
        environmentId,
        input: { reason: "user stopped computer control from settings" },
      });
      setNotice(
        result._tag === "Success"
          ? result.value.errors.length === 0
            ? gt`All computer control stopped.`
            : gt`Some targets did not stop. Try the emergency stop again.`
          : gt`Stop failed`,
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : gt`Stop failed`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPageContainer>
      <div className="px-3 sm:px-4">
        <h1 className="font-tess-display text-2xl">{gt`Computer use`}</h1>
        <p className="text-sm text-muted-foreground">
          {gt`The access Tess uses to work on this computer, and the apps that stay yours.`}
        </p>
      </div>
      <ComputerUsePermissions modeControls={modeControls} />
      <SettingsSection
        id="computer-use-apps"
        title={gt`Apps Tess never controls`}
        description={gt`Tess will not type, click, or read in these apps on this computer.`}
      >
        {apps.length === 0 ? (
          <SettingsRow
            title={gt`No apps are blocked yet`}
            description={gt`Add the apps that stay yours, like a password manager or your bank.`}
          />
        ) : null}
        <SettingsAppPicker
          apps={apps}
          disabled={!canManage}
          inputLabel={gt`App name`}
          onAdd={(app) => void update({ tessComputerUseBlockedApps: [...apps, app] })}
          onRemove={(app) =>
            void update({ tessComputerUseBlockedApps: apps.filter((value) => value !== app) })
          }
        />
        {offeredSuggestions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 px-3 pb-3 sm:px-4">
            <span className="text-xs text-muted-foreground">{gt`Common ones`}</span>
            {offeredSuggestions.map((app) => (
              <Button
                key={app}
                size="sm"
                variant="ghost"
                disabled={!canManage}
                aria-label={gt`Never control ${{ app }}`}
                onClick={() => void update({ tessComputerUseBlockedApps: [...apps, app] })}
              >
                {app}
              </Button>
            ))}
          </div>
        ) : null}
      </SettingsSection>
      <SettingsSection
        id="computer-use-background"
        title={gt`Working in the background`}
        description={gt`Tess can prepare work out of sight, and you can stop everything at once.`}
      >
        <SettingsRow
          title={gt`Hidden workspace`}
          description={gt`Tess can prepare pages and files out of sight instead of taking over your screen.`}
          control={
            <Switch
              aria-label={gt`Hidden workspace`}
              checked={!modeControls.disabledModes.includes("backgroundWorkspace")}
              disabled={!modeControls.canManage}
              onCheckedChange={(on) => modeControls.setMode("backgroundWorkspace", on)}
            />
          }
        />
        <SettingsRow
          title={gt`Emergency stop`}
          description={gt`While Tess is controlling your screen, press ${{ shortcut: stopShortcut }} to stop everything.`}
          status={notice}
          control={
            <Button
              variant="destructive-outline"
              size="sm"
              disabled={!environmentId || busy}
              onClick={() => void stop()}
            >
              {gt`Stop everything`}
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function useComputerUseModeControls(environmentId: EnvironmentId | null) {
  const disabledModes = usePrimarySettings((settings) => settings.tessComputerUseDisabledModes);
  const update = useUpdatePrimarySettings();
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);

  const setMode = (mode: ComputerUseMode, on: boolean) => {
    const withoutMode = disabledModes.filter((value) => value !== mode);
    void update({
      tessComputerUseDisabledModes: on ? withoutMode : [...withoutMode, mode],
    });
  };

  return { disabledModes, canManage, setMode };
}

type ComputerUseModeControls = ReturnType<typeof useComputerUseModeControls>;

function ComputerUseModeRow({
  mode,
  title,
  description,
  modeControls,
}: {
  readonly mode: ComputerUseMode;
  readonly title: string;
  readonly description: string;
  readonly modeControls: ComputerUseModeControls;
}) {
  return (
    <SettingsRow
      className="rounded-none"
      title={title}
      description={description}
      control={
        <Switch
          aria-label={title}
          checked={!modeControls.disabledModes.includes(mode)}
          disabled={!modeControls.canManage}
          onCheckedChange={(on) => modeControls.setMode(mode, on)}
        />
      }
    />
  );
}

function AdvancedComputerUseControls({
  modeControls,
}: {
  readonly modeControls: ComputerUseModeControls;
}) {
  const gt = useGT();
  const client = useClientSettings();
  const [open, setOpen] = useState(false);
  const modes: ReadonlyArray<{
    mode: ComputerUseMode;
    title: string;
    detail: string;
  }> = [
    {
      mode: "privateBrowser",
      title: gt`Private browser`,
      detail: gt`Tess uses her own browser without seeing your tabs or accounts.`,
    },
    {
      mode: "pairedBrowser",
      title: gt`Your browser`,
      detail: gt`Tess uses only sites you allow in your signed-in browser.`,
    },
    {
      mode: "delegatedAgent",
      title: gt`Hand off to agents`,
      detail: gt`Longer work runs as a coding agent with its own thread.`,
    },
    {
      mode: "realScreen",
      title: gt`Your screen`,
      detail: gt`Tess can use the mouse and keyboard after asking each time.`,
    },
  ];

  return (
    <div className="px-3 py-3 sm:px-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span className="text-sm font-medium text-foreground">{gt`More choices`}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {gt`Browsers, agents, your screen, and the edge light`}
        </span>
      </button>
      {open ? (
        <div className="mt-3 divide-y divide-border/50 overflow-hidden rounded-lg border border-border/50">
          {modes.map((item) => (
            <ComputerUseModeRow
              key={item.mode}
              mode={item.mode}
              title={item.title}
              description={item.detail}
              modeControls={modeControls}
            />
          ))}
          <SettingsRow
            className="rounded-none"
            title={gt`Glow around the screen`}
            description={gt`A thin edge light shows while Tess is using your screen.`}
            control={
              <span className="flex items-center gap-2">
                <Button size="sm" variant="outline" onClick={previewScreenControlGlow}>
                  {gt`Preview`}
                </Button>
                <Switch
                  aria-label={gt`Glow around the screen`}
                  checked={client.tessScreenControlGlowEnabled}
                  onCheckedChange={(on) =>
                    void updateClientSettings({ tessScreenControlGlowEnabled: on })
                  }
                />
              </span>
            }
          />
          <SettingsRow
            className="rounded-none"
            title={gt`Floating orb`}
            description={gt`A small orb shows Tess while this app is in the background.`}
            control={
              <Switch
                aria-label={gt`Floating orb`}
                checked={client.tessBackgroundOrbEnabled}
                onCheckedChange={(on) =>
                  void updateClientSettings({ tessBackgroundOrbEnabled: on })
                }
              />
            }
          />
          <SettingsRow
            className="rounded-none"
            title={gt`Orb size`}
            description={gt`Choose a smaller or larger floating orb.`}
            control={
              <Select
                value={client.tessBackgroundOrbSize}
                disabled={!client.tessBackgroundOrbEnabled}
                onValueChange={(value) => {
                  if (value === "small" || value === "medium")
                    void updateClientSettings({ tessBackgroundOrbSize: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Orb size`}>
                  <SelectValue>
                    {client.tessBackgroundOrbSize === "small" ? gt`Small` : gt`Medium`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="small">{gt`Small`}</SelectItem>
                  <SelectItem value="medium">{gt`Medium`}</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        </div>
      ) : null}
    </div>
  );
}

function ComputerUsePermissions({
  modeControls,
}: {
  readonly modeControls: ComputerUseModeControls;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { state, refreshError } = useAtomValue(desktopSnapShotAtom);
  const bridge = getDesktopSnapShotBridge();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const grant = async (action: DesktopSnapShotSetupAction) => {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      await bridge.setupSnapShot(action);
      await refreshDesktopSnapShotState(registry, (cause) => setError(String(cause)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  // Without the desktop app nothing can be read or granted here, so the rows still say what the
  // Mac must allow and where to do it, instead of hiding the requirement.
  const checkedHere = bridge !== null;
  const permissions = state?.macPermissions;
  const asksOnlyOnMac = checkedHere && state !== null && permissions === undefined;
  const uncheckedReason = checkedHere ? gt`Checking…` : gt`Checked in Tess on this Mac`;

  return (
    <SettingsSection
      id="computer-use-setup"
      title={gt`Setup and permissions`}
      description={gt`Tess uses these macOS permissions only when she works on this computer.`}
    >
      {asksOnlyOnMac ? (
        <SettingsRow
          title={gt`Permission status`}
          description={gt`macOS permissions are not used on this device.`}
        />
      ) : (
        <>
          <PermissionRow
            icon={<MonitorIcon className="size-5" />}
            title={gt`Screen recording`}
            description={gt`Lets Tess see the screen when you ask her to work there.`}
            granted={permissions?.screenRecording}
            uncheckedReason={uncheckedReason}
            busy={busy}
            {...(checkedHere ? { onFix: () => void grant("allow-screen-recording") } : {})}
          />
          <PermissionRow
            icon={<MousePointerIcon className="size-5" />}
            title={gt`Accessibility`}
            description={gt`Lets Tess use the mouse and keyboard in apps you allow.`}
            granted={permissions?.accessibility}
            uncheckedReason={uncheckedReason}
            busy={busy}
            {...(checkedHere ? { onFix: () => void grant("allow-accessibility") } : {})}
          />
        </>
      )}
      {error || refreshError ? (
        <SettingsRow
          title={gt`Could not check permissions`}
          description={error ?? refreshError?.message}
        />
      ) : null}
      <AdvancedComputerUseControls modeControls={modeControls} />
    </SettingsSection>
  );
}

function PermissionRow({
  icon,
  title,
  description,
  granted,
  uncheckedReason,
  busy,
  onFix,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  /** Undefined until a client that can read macOS permissions has answered. */
  readonly granted: boolean | undefined;
  readonly uncheckedReason: string;
  readonly busy: boolean;
  readonly onFix?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 py-3 sm:flex-nowrap sm:px-4">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        {icon}
      </div>
      <div className="min-w-0 flex-1 basis-52">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <p className="text-xs leading-normal text-muted-foreground">{description}</p>
      </div>
      <div className="ms-auto flex items-center gap-2">
        {granted === true ? (
          <span role="status" className="flex items-center gap-1 text-xs text-success">
            <CircleCheckIcon className="size-4" aria-hidden />
            {gt`Allowed`}
          </span>
        ) : granted === false ? (
          <>
            <span role="status" className="text-xs text-warning">
              {gt`Needs permission`}
            </span>
            {onFix ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={onFix}>
                {gt`Fix`}
              </Button>
            ) : null}
          </>
        ) : (
          <span role="status" className="text-xs text-muted-foreground">
            {uncheckedReason}
          </span>
        )}
      </div>
    </div>
  );
}
