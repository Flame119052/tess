import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { miniMaxModels, permissionMode, resolveModel } from "./adapter.ts";
import { MiniMaxCodeSettings } from "./settings.ts";

const decodeSettings = Schema.decodeSync(MiniMaxCodeSettings);

describe("MiniMax Code ACP", () => {
  const offered = [
    "minimax/example#thinking",
    "minimax/example#none-thinking",
    "custom_provider:test/example",
  ];
  it("preserves variants and refuses a non-MiniMax default or a missing model", () => {
    expect(resolveModel("default", "custom_provider:test/example", offered)).toBeUndefined();
    expect(resolveModel("example", "minimax/example#thinking", offered)).toBeUndefined();
    expect(resolveModel("example#thinking", "", offered)).toBe("minimax/example#thinking");
    expect(resolveModel("default", "minimax/example#none-thinking", offered)).toBe(
      "minimax/example#none-thinking",
    );
    expect(resolveModel("custom_provider:test/example", "", offered)).toBeUndefined();
  });
  it("only offers native models and scopes effort and window controls to the current model", () => {
    const select = (id: string, category: string, currentValue: string, values: string[]) => ({
      id,
      category,
      type: "select" as const,
      name: id,
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    });
    const models = miniMaxModels(decodeSettings({ customModels: ["injected"] }), [
      select("model", "model", "minimax/example#thinking", offered),
      select("permissionMode", "_permission", "default", ["default", "bypassPermissions"]),
      select("thinkingEffort", "thought_level", "high", ["low", "high"]),
      select("contextWindow", "model_config", "100", ["100", "200"]),
    ]);
    expect(models.map((model) => model.slug)).toEqual(offered.slice(0, 2));
    expect(models[0]?.capabilities?.optionDescriptors?.map((option) => option.id)).toEqual([
      "thinkingEffort",
      "contextWindow",
    ]);
    expect(models[1]?.capabilities?.optionDescriptors).toEqual([]);
  });
  it("never offers the CLI-only advisor switch over ACP", () => {
    // mcode's `--advisor` is a TUI/run flag with the default unchanged; the ACP
    // runner advertises no advisor config option, so Tess must not offer or
    // spend on one by default.
    const select = (id: string, category: string, currentValue: string, values: string[]) => ({
      id,
      category,
      type: "select" as const,
      name: id,
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    });
    const models = miniMaxModels(decodeSettings({}), [
      select("model", "model", "minimax/example#thinking", offered),
      select("advisor", "advisor", "off", ["off", "minimax/M4#high"]),
    ]);
    expect(models[0]?.capabilities?.optionDescriptors).toEqual([]);
  });
  it("uses native permissions without widening a ceiling or an explicit override", () => {
    const policy = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
    expect(permissionMode(policy)).toBe("bypassPermissions");
    expect(permissionMode({ ...policy, runtimeMode: "auto" })).toBe("auto");
    expect(permissionMode({ ...policy, maxRuntimeMode: "approval-required" })).toBe("default");
    expect(permissionMode({ ...policy, sandboxPolicy: {} })).toBe("default");
    // mcode's ACP runner accepts exactly these three permission values.
    const native = new Set(["default", "auto", "bypassPermissions"]);
    for (const runtimeMode of ["auto", "full-access", "approval-required"] as const) {
      expect(native.has(permissionMode({ ...policy, runtimeMode }))).toBe(true);
    }
    expect(permissionMode({ ...policy, runtimeMode: "approval-required" })).toBe("default");
    expect(permissionMode({ ...policy, approvalPolicy: "never" })).toBe("default");
  });
});
