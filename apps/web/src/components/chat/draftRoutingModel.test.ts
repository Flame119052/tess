import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { machineCanRunSelections, providerCanRunSelection } from "./draftRoutingModel";

function provider(
  driver: string,
  models: ReadonlyArray<Partial<ServerProviderModel> & { slug: string }>,
  extra: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-12-13T00:00:00.000Z",
    models: models.map((model) => ({
      name: model.slug,
      isCustom: false,
      capabilities: null,
      ...model,
    })),
    slashCommands: [],
    skills: [],
    ...extra,
  };
}

const selection = (driver: string, model: string) =>
  createModelSelection(ProviderInstanceId.make(driver), model);
const NOW = Date.parse("2026-12-13T00:00:00.000Z");

describe("providerCanRunSelection", () => {
  it("names the model by slug, display name or catalog alias", () => {
    const codex = provider("codex", [{ slug: "gpt-5.4", name: "GPT 5.4", aliases: ["five-four"] }]);
    for (const model of ["gpt-5.4", "GPT 5.4", "five-four"])
      expect(providerCanRunSelection(codex, selection("codex", model), NOW)).toBe(true);
    expect(providerCanRunSelection(codex, selection("codex", "gpt-5.5"), NOW)).toBe(false);
  });

  it("does not take an empty catalog as proof", () => {
    expect(providerCanRunSelection(provider("codex", []), selection("codex", "gpt-5.4"), NOW)).toBe(
      false,
    );
  });

  it("follows the session's model for a provider default marker", () => {
    const agy = provider("antigravity", []);
    expect(providerCanRunSelection(agy, selection("antigravity", "antigravity-default"), NOW)).toBe(
      true,
    );
    expect(providerCanRunSelection(provider("pi", []), selection("pi", "default"), NOW)).toBe(true);
  });

  it("requires a usable account catalog for Muse and for providers with no default marker", () => {
    for (const driver of ["muse", "devin", "codex"]) {
      expect(providerCanRunSelection(provider(driver, []), selection(driver, "default"), NOW)).toBe(
        false,
      );
    }
    expect(
      providerCanRunSelection(
        provider("muse", [{ slug: "spark" }]),
        selection("muse", "default"),
        NOW,
      ),
    ).toBe(true);
  });

  it("refuses another instance's model", () => {
    const codex = provider("codex", [{ slug: "gpt-5.4" }]);
    expect(providerCanRunSelection(codex, selection("claudeAgent", "gpt-5.4"), NOW)).toBe(false);
  });

  it("refuses a model on a signed-out sub-provider", () => {
    const fx = provider("fx", [{ slug: "m", subProvider: "backend" }], {
      subProviders: [{ name: "backend", unavailableReason: "Signed out" }],
    });
    expect(providerCanRunSelection(fx, selection("fx", "m"), NOW)).toBe(false);
  });

  it("refuses only the model whose quota is used up", () => {
    const opencode = provider(
      "opencode",
      [{ slug: "openai/gpt-5" }, { slug: "anthropic/claude" }],
      {
        usageLimits: {
          checkedAt: "2026-12-13T00:00:00.000Z",
          windows: [
            { id: "p", kind: "other", label: "Daily", usedPercent: 100, providerIds: ["openai"] },
          ],
        },
      },
    );
    expect(providerCanRunSelection(opencode, selection("opencode", "openai/gpt-5"), NOW)).toBe(
      false,
    );
    expect(providerCanRunSelection(opencode, selection("opencode", "anthropic/claude"), NOW)).toBe(
      true,
    );
  });

  it("accepts a window that has already reset", () => {
    const codex = provider("codex", [{ slug: "gpt-5.4" }], {
      usageLimits: {
        checkedAt: "2026-12-13T00:00:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: "2026-12-12T00:00:00.000Z",
          },
        ],
      },
    });
    expect(providerCanRunSelection(codex, selection("codex", "gpt-5.4"), NOW)).toBe(true);
  });
});

describe("machineCanRunSelections", () => {
  const providers = [
    provider("codex", [{ slug: "a" }]),
    provider("claudeAgent", [{ slug: "b" }], { status: "error" }),
  ];

  it("needs a healthy matching instance for every selection", () => {
    expect(machineCanRunSelections(providers, [selection("codex", "a")], undefined, null)).toBe(
      true,
    );
    expect(
      machineCanRunSelections(
        providers,
        [selection("codex", "a"), selection("claudeAgent", "b")],
        undefined,
        null,
      ),
    ).toBe(false);
    expect(machineCanRunSelections(undefined, [selection("codex", "a")], undefined, null)).toBe(
      false,
    );
  });

  it("avoids switching to another driver or a hidden model with the same account id", () => {
    const source = provider("codex", [{ slug: "a" }]);
    const picks = [selection("codex", "a")];
    const settings = {
      providerInstances: {},
      projectSettingsOverrides: {},
      providerModelPreferences: { [source.instanceId]: { hiddenModels: ["a"], modelOrder: [] } },
    };
    expect(machineCanRunSelections([source], picks, settings, null)).toBe(false);
    expect(
      machineCanRunSelections(
        [source],
        picks,
        { ...settings, providerModelPreferences: null },
        null,
      ),
    ).toBe(true);
    const different = { ...source, driver: ProviderDriverKind.make("claudeAgent") };
    expect(machineCanRunSelections([different], picks, undefined, null, [source])).toBe(false);
  });

  it("has no constraint without selections", () => {
    expect(machineCanRunSelections(undefined, [], undefined, null)).toBe(true);
  });
});
