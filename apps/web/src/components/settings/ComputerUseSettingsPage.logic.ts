import type { ComputerUseMode } from "@t3tools/contracts";

/** Apps most people want shut out first, offered as one tap each. */
export const SUGGESTED_BLOCKED_APPS = ["Passwords", "Keychain Access", "1Password", "Bitwarden"] as const;

/** Turning a control on or off, with the way back kept: on removes it from the off list. */
export function nextDisabledModes(
  disabledModes: ReadonlyArray<ComputerUseMode>,
  mode: ComputerUseMode,
  on: boolean,
): Array<ComputerUseMode> {
  const withoutMode = disabledModes.filter((value) => value !== mode);
  return on ? withoutMode : [...withoutMode, mode];
}

export function offeredBlockedAppSuggestions(
  blockedApps: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return SUGGESTED_BLOCKED_APPS.filter((app) => !blockedApps.includes(app));
}

export function addBlockedApp(
  blockedApps: ReadonlyArray<string>,
  app: string,
): Array<string> {
  const name = app.trim();
  if (name === "" || blockedApps.includes(name)) return [...blockedApps];
  return [...blockedApps, name];
}

export function removeBlockedApp(
  blockedApps: ReadonlyArray<string>,
  app: string,
): Array<string> {
  return blockedApps.filter((value) => value !== app);
}

export type MacPermissionStatus = "allowed" | "needs-permission" | "unchecked";

/** Undefined means no client that can read macOS permissions has answered yet. */
export function macPermissionStatus(granted: boolean | undefined): MacPermissionStatus {
  if (granted === true) return "allowed";
  if (granted === false) return "needs-permission";
  return "unchecked";
}

export type MacPermission = "screenRecording" | "accessibility";

/** The System Settings pane where each permission is turned on, named when it is missing. */
export function macPermissionSettingsPane(permission: MacPermission): string {
  return permission === "screenRecording" ? "Screen Recording" : "Accessibility";
}
