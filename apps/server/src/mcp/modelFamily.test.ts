import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { PlacementMachine } from "./helperPlacement.ts";
import { modelFamily, reviewerChoices } from "./modelFamily.ts";

const provider = (
  driver: string,
  models: PlacementMachine["providers"][number]["models"],
  canRun = true,
): PlacementMachine["providers"][number] => ({
  providerInstanceId: ProviderInstanceId.make(driver),
  driverKind: ProviderDriverKind.make(driver),
  displayName: driver,
  models,
  canRunChildTask: canRun,
  canRunCrossProviderChildTask: canRun,
  constraints: [],
});

const machine = (providers: PlacementMachine["providers"]): PlacementMachine => ({
  environmentId: null,
  label: "Mac",
  helpersHere: "always",
  runningHelpers: 0,
  maxHelpers: null,
  load: "calm",
  providers,
});

describe("modelFamily", () => {
  it.each([
    ["claude-opus-4-7", "anthropic"],
    ["anthropic/claude-sonnet-4-6", "anthropic"],
    ["gpt-5.4", "openai"],
    ["o3", "openai"],
    ["gemini-3-pro", "google"],
    ["grok-code-fast", "xai"],
    ["swe-1.5", "cognition"],
    ["kimi-k2", "moonshot"],
    ["auto", null],
  ] as const)("%s is %s", (model, family) => {
    expect(modelFamily(model)).toBe(family);
  });
});

describe("reviewerChoices", () => {
  it("offers nothing when the author's family is unknown", () => {
    expect(
      reviewerChoices("auto", "codex", [
        machine([provider("claudeAgent", [{ id: "claude-sonnet-4-6" }])]),
      ]),
    ).toEqual([]);
  });

  it("offers only other families, favorites first, and nothing a provider cannot run", () => {
    const choices = reviewerChoices("gpt-5.4", "codex", [
      machine([
        provider("codex", [{ id: "gpt-5.4" }, { id: "gemini-3-pro", favorite: true }]),
        provider("claudeAgent", [
          { id: "claude-sonnet-4-6" },
          { id: "claude-opus-4-7", favorite: true },
        ]),
        provider("cursor", [{ id: "auto" }, { id: "gemini-3-pro" }]),
        provider("grok", [{ id: "grok-code-fast" }], false),
      ]),
      machine([provider("claudeAgent", [{ id: "claude-sonnet-4-6" }])]),
    ]);
    expect(choices).toEqual([
      { driverKind: "claudeAgent", model: "claude-opus-4-7" },
      { driverKind: "claudeAgent", model: "claude-sonnet-4-6" },
      { driverKind: "cursor", model: "gemini-3-pro" },
    ]);
  });
});
