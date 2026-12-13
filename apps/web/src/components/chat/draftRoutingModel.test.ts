import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  machineCanRunSelections,
  providerCanRunSelection,
  routingChecksForSelections,
} from "./draftRoutingModel";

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

  it("checks the runtime's actual choice for default models", () => {
    const pick = selection("antigravity", "antigravity-default");
    expect(providerCanRunSelection(provider("antigravity", []), pick, NOW)).toBe(false);
    const agy = provider("antigravity", [
      { slug: "m", isDefault: true, aliases: ["antigravity-default"] },
    ]);
    expect(providerCanRunSelection(agy, pick, NOW)).toBe(true);
    expect(providerCanRunSelection(agy, pick, NOW, ["m"])).toBe(false);
    for (const driver of ["muse", "devin", "codex", "pi", "fx", "acpRegistry"]) {
      expect(providerCanRunSelection(provider(driver, []), selection(driver, "default"), NOW)).toBe(
        false,
      );
    }
    for (const driver of ["muse", "acpRegistry"]) {
      const choice = selection(driver, "default");
      expect(providerCanRunSelection(provider(driver, [{ slug: "only" }]), choice, NOW)).toBe(
        false,
      );
      expect(
        providerCanRunSelection(provider(driver, [{ slug: "m", isDefault: true }]), choice, NOW),
      ).toBe(true);
    }
  });

  it("keeps Pi routable for a named model when its active backend cannot run", () => {
    const pi = provider("pi", [{ slug: "default" }, { slug: "working/model" }]);
    expect(providerCanRunSelection(pi, selection("pi", "default"), NOW)).toBe(false);
    expect(providerCanRunSelection(pi, selection("pi", "working/model"), NOW)).toBe(true);
    const ready = { ...pi, runtimeDefaultModel: "working/model" };
    expect(providerCanRunSelection(ready, selection("pi", "default"), NOW)).toBe(true);
    expect(providerCanRunSelection(ready, selection("pi", "default"), NOW, ["working/model"])).toBe(
      false,
    );
    expect(
      providerCanRunSelection(
        { ...pi, runtimeDefaultModel: "other/model" },
        selection("pi", "default"),
        NOW,
      ),
    ).toBe(false);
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

describe("project-aware automatic moves", () => {
  beforeEach(() => {
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const workspace = {
    cwd: "/worker/project",
    checkedAt: new Date(NOW).toISOString(),
    slashCommands: [],
    skills: [],
  };
  const matches = (candidate: ServerProvider, model: string) =>
    machineCanRunSelections(
      [candidate],
      [selection(candidate.driver, model)],
      undefined,
      null,
      undefined,
      workspace.cwd,
    );

  it("waits for a usable OpenCode folder scan before trusting a machine catalog", () => {
    for (const driver of ["opencode", "opendesign"]) {
      const machine = provider(driver, [{ slug: "global" }]);
      expect(matches(machine, "global")).toBe(false);
      expect(
        machineCanRunSelections([machine], [selection(driver, "global")], undefined, null),
      ).toBe(false);
      for (const snapshot of [
        { ...workspace, cwd: "/other" },
        { ...workspace, modelsPending: true },
        { ...workspace, checkedAt: "2021-12-01T00:00:00.000Z" },
      ]) {
        expect(matches({ ...machine, workspaceSnapshots: [snapshot] }, "global")).toBe(false);
      }
      expect(matches({ ...machine, workspaceSnapshots: [workspace] }, "global")).toBe(true);
      const local = {
        ...machine,
        workspaceSnapshots: [
          { ...workspace, models: provider(driver, [{ slug: "folder" }]).models },
        ],
      };
      expect(matches(local, "global")).toBe(false);
      expect(matches(local, "folder")).toBe(true);
    }
    expect(matches(provider("codex", [{ slug: "global" }]), "global")).toBe(true);
  });

  it("checks fx's folder-specific default against the signed-in backend", () => {
    const fx = provider(
      "fx",
      [
        { slug: "default", isDefault: true },
        { slug: "backend:a", subProvider: "Backend" },
        { slug: "blocked:b", subProvider: "Blocked" },
      ],
      { subProviders: [{ name: "Blocked", unavailableReason: "Sign in" }] },
    );
    expect(matches(fx, "default")).toBe(false);
    expect(matches(fx, "backend:a")).toBe(true);
    const scoped = (runtimeDefaultModel: string) => ({
      ...fx,
      workspaceSnapshots: [{ ...workspace, runtimeDefaultModel }],
    });
    expect(matches(scoped("backend:a"), "default")).toBe(true);
    expect(matches(scoped("blocked:b"), "default")).toBe(false);
    expect(matches(scoped("unknown:c"), "default")).toBe(false);
  });
});

describe("routingChecksForSelections", () => {
  it("checks one account once for all of its requested models and leaves unrelated accounts alone", () => {
    const pending = provider("opencode", []);
    const providers = [provider("codex", []), pending, provider("devin", [])];
    const checks = routingChecksForSelections(
      providers,
      [
        selection("codex", "model"),
        selection("opencode", "one"),
        selection("opencode", "two"),
        selection("opencode", "one"),
      ],
      "/folder",
    );
    expect(checks).toEqual([
      { instanceId: "codex", routingModels: ["model"] },
      { instanceId: "opencode", cwd: "/folder", routingModels: ["one", "two"] },
    ]);
  });
  it("checks the correct project for the fx default even if a named selection comes first", () => {
    const fx = provider("fx", []);
    expect(
      routingChecksForSelections(
        [fx],
        [selection("fx", "known"), selection("fx", "default")],
        "/folder",
      ),
    ).toEqual([{ instanceId: "fx", cwd: "/folder", routingModels: ["known", "default"] }]);
    expect(routingChecksForSelections([fx], [selection("fx", "known")], "/folder")).toEqual([
      { instanceId: "fx", routingModels: ["known"] },
    ]);
  });
});
