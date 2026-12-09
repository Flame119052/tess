import { describe, expect, it } from "@effect/vitest";

import { ClientSettingsSchema, ServerSettings } from "./settings.ts";
import { TESS_SETTING_SCOPE_ENTRIES, type TessSettingScopeEntry } from "./tessSettingsScope.ts";

const tessKey = (key: string) =>
  key.startsWith("tess") || key.startsWith("tts") || key.startsWith("voiceMicrophone");

describe("Tess setting scope registry", () => {
  it("declares exactly one scope for every Tess-shaped server and client setting key", () => {
    const entriesByKey = new Map<string, TessSettingScopeEntry>(
      TESS_SETTING_SCOPE_ENTRIES.map((entry) => [`${entry.surface}.${entry.key}`, entry] as const),
    );
    expect(entriesByKey.size).toBe(TESS_SETTING_SCOPE_ENTRIES.length);

    const serverKeys = Object.keys(ServerSettings.fields).filter(tessKey);
    const clientKeys = Object.keys(ClientSettingsSchema.fields).filter(tessKey);
    const expected = [
      ...serverKeys.map((key) => `server.${key}`),
      ...clientKeys.map((key) => `client.${key}`),
    ].sort();
    expect([...entriesByKey.keys()].sort()).toEqual(expected);
    for (const key of expected) {
      expect(entriesByKey.get(key)?.scope, key).toMatch(/^(follows_tess|per_environment)$/u);
    }
  });

  it("keeps screen-presence appearance choices on the device showing them", () => {
    const scopeFor = (key: string) =>
      TESS_SETTING_SCOPE_ENTRIES.find((entry) => entry.surface === "client" && entry.key === key)
        ?.scope;
    expect(scopeFor("tessScreenControlGlowEnabled")).toBe("per_environment");
    expect(scopeFor("tessBackgroundOrbEnabled")).toBe("per_environment");
    expect(scopeFor("tessBackgroundOrbSize")).toBe("per_environment");
  });
});
