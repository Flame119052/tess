import { describe, expect, it } from "vite-plus/test";

import {
  addBlockedApp,
  macPermissionSettingsPane,
  macPermissionStatus,
  nextDisabledModes,
  offeredBlockedAppSuggestions,
  removeBlockedApp,
} from "./ComputerUseSettingsPage.logic";

describe("nextDisabledModes", () => {
  it("turns a control off and back on again", () => {
    expect(nextDisabledModes([], "realScreen", false)).toEqual(["realScreen"]);
    expect(nextDisabledModes(["realScreen"], "realScreen", true)).toEqual([]);
  });

  it("keeps the other controls as they are", () => {
    expect(nextDisabledModes(["privateBrowser"], "realScreen", false)).toEqual([
      "privateBrowser",
      "realScreen",
    ]);
    expect(nextDisabledModes(["privateBrowser", "realScreen"], "realScreen", false)).toEqual([
      "privateBrowser",
      "realScreen",
    ]);
  });
});

describe("blocked apps", () => {
  it("adds an app once, trimmed", () => {
    expect(addBlockedApp([], " 1Password ")).toEqual(["1Password"]);
    expect(addBlockedApp(["1Password"], "1Password")).toEqual(["1Password"]);
    expect(addBlockedApp(["1Password"], "  ")).toEqual(["1Password"]);
  });

  it("lets an app be used again by removing it", () => {
    expect(removeBlockedApp(["1Password", "Bank"], "1Password")).toEqual(["Bank"]);
    expect(removeBlockedApp(["Bank"], "1Password")).toEqual(["Bank"]);
  });

  it("offers only the common apps that are not already blocked", () => {
    expect(offeredBlockedAppSuggestions([])).toEqual([
      "Passwords",
      "Keychain Access",
      "1Password",
      "Bitwarden",
    ]);
    expect(offeredBlockedAppSuggestions(["1Password", "Bank"])).toEqual([
      "Passwords",
      "Keychain Access",
      "Bitwarden",
    ]);
  });
});

describe("mac permissions", () => {
  it("names the state a permission row shows", () => {
    expect(macPermissionStatus(true)).toBe("allowed");
    expect(macPermissionStatus(false)).toBe("needs-permission");
    expect(macPermissionStatus(undefined)).toBe("unchecked");
  });

  it("names the System Settings pane where each permission is granted", () => {
    expect(macPermissionSettingsPane("screenRecording")).toBe("Screen Recording");
    expect(macPermissionSettingsPane("accessibility")).toBe("Accessibility");
  });
});
