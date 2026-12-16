import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { readAppearanceModePreference, readThemePreference } from "./useTheme";

function storage(values: Record<string, string>) {
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values[key] ?? null } });
}

afterEach(() => vi.unstubAllGlobals());

describe("initial theme preference", () => {
  it("defaults a fresh client to Tess Ink following the system", () => {
    storage({});
    expect(readThemePreference()).toBe("tess-ink");
    expect(readAppearanceModePreference("tess-ink")).toBe("system");
  });
  it("keeps explicit stock and palette choices", () => {
    for (const theme of ["system", "light", "dark", "grove", "tess-ink"]) {
      storage({ "tess:theme": theme });
      expect(readThemePreference()).toBe(theme);
    }
    expect(readAppearanceModePreference("tess-ink")).toBe("light");
  });
  it("keeps the stock base for an existing mixed palette", () => {
    storage({ "tess:theme-halves:v1": JSON.stringify({ dark: "grove" }) });
    expect(readThemePreference()).toBe("system");
  });
});
