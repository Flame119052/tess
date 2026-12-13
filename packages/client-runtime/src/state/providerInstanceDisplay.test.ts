import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

import {
  providerAccountLabel,
  resolveProviderInstanceDisplayName,
} from "./providerInstanceDisplay.ts";

describe("provider names on linked machines", () => {
  const snapshot = {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("second"),
    displayName: "Claude (limited t3agent)",
  };
  it("uses Claude for the legacy label on every surface without changing the account", () => {
    expect(providerAccountLabel("  CLAUDE (limited t3agent) ")).toBe("Claude");
    expect(resolveProviderInstanceDisplayName(snapshot)).toBe("Claude");
    expect(snapshot.displayName).toBe("Claude (limited t3agent)");
  });
  it("keeps custom names and distinguishes another account with the default label", () => {
    for (const displayName of ["Claude Work", "Claude (limited t3agent) · Work"]) {
      expect(providerAccountLabel(displayName)).toBe(displayName);
      expect(resolveProviderInstanceDisplayName({ ...snapshot, displayName })).toBe(displayName);
    }
    expect(resolveProviderInstanceDisplayName({ ...snapshot, displayName: "Claude" })).toBe(
      "Second",
    );
  });
});
