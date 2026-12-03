import { describe, expect, it } from "vite-plus/test";

import { defaultRoles, judgeFamilyConflict } from "./TessMindModels.ts";

describe("TessMindModels roles", () => {
  it("defaults every role to a subscription model and keeps the judge a different family", () => {
    const roles = defaultRoles().roles;
    expect(roles.every((r) => r.backend === "subscription")).toBe(true);
    expect(roles.find((r) => r.role === "judge")?.model).toBe("swe-2-1-medium");
    expect(roles.find((r) => r.role === "dream")?.model).toBe("gpt-6.1-terra");
    expect(judgeFamilyConflict(roles)).toBeNull();
  });

  it("refuses a judge that is the same model as a role it grades, in either tier", () => {
    const roles = defaultRoles().roles;
    const sameSub = roles.map((r) =>
      r.role === "judge" ? { ...r, providerInstanceId: "codex", model: "gpt-6.1-terra" } : r,
    );
    expect(judgeFamilyConflict(sameSub)).toMatch(/judge/);
    const local = roles.map((r) => ({
      ...r,
      backend: "local" as const,
      localBaseUrl: "http://127.0.0.1:18431/v1",
    }));
    expect(judgeFamilyConflict(local)).toMatch(/judge/);
  });
});
