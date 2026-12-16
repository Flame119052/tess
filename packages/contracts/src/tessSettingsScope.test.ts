import { describe, expect, it } from "vite-plus/test";

import { ClientSettingsSchema, ServerSettings, TessEnvironmentOverrides } from "./settings.ts";
import { TessEntityPortableSettings } from "./tessEntity.ts";
import {
  TESS_SETTING_SCOPE_ENTRIES,
  isTessFollowsServerSettingKey,
  tessSettingScopeEntry,
  type TessSettingScopeEntry,
} from "./tessSettingsScope.ts";

const entryId = (entry: Pick<TessSettingScopeEntry, "surface" | "key">) =>
  `${entry.surface}.${entry.key}`;

describe("Tess setting scope registry", () => {
  it("declares exactly one scope for every server and client setting key", () => {
    const entriesByKey = new Map<string, TessSettingScopeEntry>(
      TESS_SETTING_SCOPE_ENTRIES.map((entry) => [entryId(entry), entry] as const),
    );
    expect(entriesByKey.size).toBe(TESS_SETTING_SCOPE_ENTRIES.length);

    const expected = [
      ...Object.keys(ServerSettings.fields).map((key) => `server.${key}`),
      ...Object.keys(ClientSettingsSchema.fields).map((key) => `client.${key}`),
    ].sort();
    expect([...entriesByKey.keys()].sort()).toEqual(expected);
    for (const key of expected) {
      expect(
        tessSettingScopeEntry(
          key.startsWith("server.") ? "server" : "client",
          key.slice(key.indexOf(".") + 1),
        )?.scope,
        key,
      ).toMatch(/^(follows_tess|per_environment)$/u);
    }
  });

  it("keeps replicated Tess settings aligned with the follows-Tess server classification", () => {
    const snapshotOnly = [
      "providerInstances",
      "providerSignInOnThisMachine",
      "providerSignInLabel",
    ];
    for (const key of snapshotOnly) {
      expect(Object.hasOwn(TessEntityPortableSettings.fields, key)).toBe(true);
    }
    expect(tessSettingScopeEntry("server", "providerInstances")?.scope).toBe("per_environment");
    expect(isTessFollowsServerSettingKey("providerInstances")).toBe(false);
    const followsTess = TESS_SETTING_SCOPE_ENTRIES.filter(
      (entry) => entry.surface === "server" && entry.scope === "follows_tess",
    ).map((entry) => entry.key);
    expect(followsTess.sort()).toEqual(
      [
        ...Object.keys(TessEntityPortableSettings.fields).filter(
          (key) => key !== "replayReceipts" && !snapshotOnly.includes(key),
        ),
        "tessSettingsReplayReceipts",
      ].sort(),
    );
  });

  it("never routes machine-override storage or mutation keys as Tess-owned settings", () => {
    expect(isTessFollowsServerSettingKey("tessEnvironmentOverrides")).toBe(false);
    expect(isTessFollowsServerSettingKey("tessEnvironmentOverride")).toBe(false);
  });

  it("marks exactly the overridable follows-Tess server settings as machine-overridable", () => {
    expect(
      TESS_SETTING_SCOPE_ENTRIES.filter(
        (entry) => entry.surface === "server" && entry.machineOverride === "supported",
      )
        .map((entry) => entry.key)
        .sort(),
    ).toEqual(
      [
        "tessRuntime",
        "tessVoiceHudEnabled",
        "tessWakeWordEnabled",
        "tessWakeWordSensitivity",
        "tessAutoSpeakResponses",
        "tessFastRuntimeEnabled",
        "tessVoiceProfile",
        "tessModelSelection",
        "tessWakeModel",
        "ttsModelId",
        "ttsOutputTier",
        "ttsVoiceId",
        "ttsRate",
        "ttsDirectionEnabled",
        "ttsModelUnloadTimeout",
      ].sort(),
    );
    expect(
      Object.keys(TessEnvironmentOverrides.fields)
        .filter((key) => key !== "tessModelPlacement")
        .sort(),
    ).toEqual(
      TESS_SETTING_SCOPE_ENTRIES.filter(
        (entry) => entry.surface === "server" && entry.machineOverride === "supported",
      )
        .map((entry) => entry.key)
        .sort(),
    );
    for (const entry of TESS_SETTING_SCOPE_ENTRIES) {
      if (entry.scope === "per_environment" && entry.key !== "tessModelPlacement") {
        expect(entry.machineOverride, entryId(entry)).toBe("not_supported");
      }
    }
  });
});
