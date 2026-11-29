import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";

describe("first-party usage providers", () => {
  it("presents and orders Devin, Mistral, and ZCode", () => {
    expect(PROVIDER_PRESENTATION.devin.label).toBe("Devin");
    expect(PROVIDER_PRESENTATION.mistral.label).toBe("Mistral");
    expect(PROVIDER_PRESENTATION.zcode.label).toBe("ZCode");
    expect(PROVIDER_ORDER).toEqual(expect.arrayContaining(["devin", "mistral", "zcode"]));
    expect(
      providersWithUsage([
        { provider: "zcode", costUsd: 0, totalTokens: 1 },
        { provider: "devin", costUsd: 0, totalTokens: 1 },
        { provider: "mistral", costUsd: 0, totalTokens: 1 },
      ]),
    ).toEqual(["devin", "mistral", "zcode"]);
  });
});

describe("rankProvidersByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 100, costUsd: 20 },
      { provider: "claude" as const, totalTokens: 200, costUsd: 10 },
    ];
    const providers = ["codex", "claude"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["claude", "codex"]);
    expect(rankProvidersByMetric(providers, totals, "cost")).toEqual(["codex", "claude"]);
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 10, costUsd: 1 },
      { provider: "claude" as const, totalTokens: 10, costUsd: 1 },
      { provider: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const providers = ["claude", "codex", "grok"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(providers).toEqual(["claude", "codex", "grok"]);
  });
});
