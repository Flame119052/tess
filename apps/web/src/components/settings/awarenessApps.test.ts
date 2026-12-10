import { describe, expect, it } from "vite-plus/test";

import {
  awarenessAppKey,
  awarenessAppLabel,
  awarenessAppSuggestions,
  awarenessRetentionOptions,
  groupAwarenessApps,
  recentAwarenessApps,
} from "./awarenessApps";

describe("awareness app labels", () => {
  it("turns bundle identifiers into the app name people recognize", () => {
    expect(awarenessAppLabel("com.1password.1password")).toBe("1Password");
    expect(awarenessAppLabel("com.google.Chrome")).toBe("Chrome");
    expect(awarenessAppLabel("com.apple.Safari")).toBe("Safari");
  });

  it("keeps a person's own words readable", () => {
    expect(awarenessAppLabel("keychain access")).toBe("Keychain Access");
    expect(awarenessAppLabel("bitwarden")).toBe("Bitwarden");
    expect(awarenessAppLabel("my-notes_app")).toBe("My Notes App");
  });

  it("does not flatten names with their own capitalization", () => {
    expect(awarenessAppLabel("iPhone Mirroring")).toBe("iPhone Mirroring");
    expect(awarenessAppLabel("macOS")).toBe("macOS");
  });

  it("gives the same key to the name and the bundle identifier", () => {
    expect(awarenessAppKey("1password")).toBe(awarenessAppKey("com.1password.1password"));
  });
});

describe("awareness app groups", () => {
  it("shows one chip for duplicate names even when defaults list both forms", () => {
    const groups = groupAwarenessApps([
      "1password",
      "bitwarden",
      "com.1password.1password",
      "keychain access",
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      "1Password",
      "Bitwarden",
      "Keychain Access",
    ]);
    expect(groups[0]?.values).toEqual(["1password", "com.1password.1password"]);
  });

  it("ignores blank entries", () => {
    expect(groupAwarenessApps(["  ", "Safari"])).toEqual([
      { key: "safari", label: "Safari", values: ["Safari"] },
    ]);
  });
});

describe("awareness app suggestions", () => {
  it("suggests the same name the server compares, not a short bundle label", () => {
    expect(
      recentAwarenessApps([
        { appName: "Google Chrome", bundleId: "com.google.Chrome" },
        { appName: "Google Chrome", bundleId: "com.google.Chrome" },
        { appName: "", bundleId: "com.apple.Safari" },
      ]),
    ).toEqual(["Google Chrome", "com.apple.Safari"]);
  });
});

describe("awareness retention lengths", () => {
  it("offers plain lengths to pick from", () => {
    expect(awarenessRetentionOptions(7)).toEqual([1, 3, 7, 14, 30, 90]);
  });

  it("keeps a saved length that is not one of the usual choices", () => {
    expect(awarenessRetentionOptions(21)).toEqual([1, 3, 7, 14, 21, 30, 90]);
  });

  it("falls back to the usual choices while the saved length is unknown", () => {
    expect(awarenessRetentionOptions(0)).toEqual([1, 3, 7, 14, 30, 90]);
  });
});

describe("awareness app suggestions", () => {
  it("offers recent apps once and hides ones already excluded", () => {
    expect(
      awarenessAppSuggestions(
        ["com.apple.Safari", "Safari", "com.1password.1password", "Slack"],
        ["1password"],
      ),
    ).toEqual(["Safari", "Slack"]);
  });
});
