import { describe, expect, it } from "vite-plus/test";

import {
  awarenessAppKey,
  awarenessAppLabel,
  awarenessAppSuggestions,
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

  it("offers recent apps once and hides ones already excluded", () => {
    expect(
      awarenessAppSuggestions(
        ["com.apple.Safari", "Safari", "com.1password.1password", "Slack"],
        ["1password"],
      ),
    ).toEqual(["Safari", "Slack"]);
  });
});
