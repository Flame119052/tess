import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { helperStartRefusal } from "./ProviderStartCheck.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");
const blocks = { find: () => undefined };

function grokBuildProvider(windows: ServerProviderUsageLimits["windows"]): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("grok-build"),
    driver: ProviderDriverKind.make("cursor"),
    displayName: "Grok Build",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  };
}

const weeklyWindow = (id: string, usedPercent: number) => ({
  id,
  kind: "weekly" as const,
  label: id === "autoPercentUsed" ? "Grok Build Models" : "Overall",
  usedPercent,
  resetsAt: "2026-09-05T12:00:00.000Z",
  windowDurationMins: 10_080,
});

describe("helperStartRefusal on unified Grok Build plans", () => {
  it("refuses a third-party model billed from prepaid credit, with that reason", () => {
    const unified = grokBuildProvider([
      weeklyWindow("totalPercentUsed", 10),
      weeklyWindow("autoPercentUsed", 10),
    ]);
    const refusal = helperStartRefusal(unified, "claude-opus-5-5", now, blocks);
    expect(refusal).toContain("Grok Build bills this model from prepaid credit");
    expect(refusal).not.toContain("has used up");
  });

  it("starts a third-party model on a legacy plan with room in its api pool", () => {
    const legacy = grokBuildProvider([
      weeklyWindow("totalPercentUsed", 10),
      weeklyWindow("autoPercentUsed", 10),
      { ...weeklyWindow("apiPercentUsed", 10), label: "Other Models" },
    ]);
    expect(helperStartRefusal(legacy, "claude-opus-5-5", now, blocks)).toBeUndefined();
  });

  it("refuses Grok when the unified weekly pool is spent, and allows it with room", () => {
    const spent = grokBuildProvider([
      weeklyWindow("totalPercentUsed", 100),
      weeklyWindow("autoPercentUsed", 100),
    ]);
    expect(helperStartRefusal(spent, "grok-4.5", now, blocks)).toContain("has used up");
    const withRoom = grokBuildProvider([
      weeklyWindow("totalPercentUsed", 10),
      weeklyWindow("autoPercentUsed", 10),
    ]);
    expect(helperStartRefusal(withRoom, "grok-4.5", now, blocks)).toBeUndefined();
  });
});
