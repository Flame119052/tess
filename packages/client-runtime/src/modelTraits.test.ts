import { ProviderInstanceId, type ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getPromptControlledTraits,
  getTraitSelectChange,
  resetProviderOptions,
} from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });
});

describe("harness options", () => {
  const descriptor = {
    id: "depth",
    role: "reasoning",
    type: "select",
    label: "Depth",
    currentValue: "low",
    options: [
      { id: "low", label: "Low", isDefault: true },
      { id: "persistent", label: "Persistent" },
      { id: "prompt", label: "Prompt" },
    ],
    promptInjectedValues: ["prompt"],
  } as const;
  const descriptors = [
    descriptor,
    { id: "tool", label: "Tool", type: "boolean", currentValue: true },
    {
      id: "speed",
      label: "Speed",
      type: "select",
      currentValue: "normal",
      options: [{ id: "normal", label: "Normal" }],
    },
  ] as const;
  const selection = { instanceId: ProviderInstanceId.make("work"), model: "astra" };
  const reported = { ...selection, options: [{ id: "depth", value: "persistent" }] };

  it("keeps explicit toggles without pinning untouched defaults or accepting hidden options", () => {
    const modelOptions = [
      { id: "tool", value: false },
      { id: "obsolete", value: "old" },
    ];
    const selected = { ...getPromptControlledTraits(descriptors, ""), descriptors, modelOptions };
    const choose = (choice: string) =>
      getTraitSelectChange(selected, descriptor, "keep this", choice);
    expect(choose("persistent")).toEqual({
      prompt: "keep this",
      modelOptions: [
        { id: "depth", value: "persistent" },
        { id: "tool", value: false },
      ],
    });
    expect(choose("prompt")).toBeNull();
    expect(choose("unavailable")).toBeNull();
  });

  it("resets stale reports only for the active model and provider instance", () => {
    const caps = { optionDescriptors: descriptors };
    expect(resetProviderOptions(caps, selection)).toBeUndefined();
    expect(resetProviderOptions(caps, selection, { ...reported, model: "other" })).toBeUndefined();
    expect(
      resetProviderOptions(caps, selection, {
        ...reported,
        instanceId: ProviderInstanceId.make("home"),
      }),
    ).toBeUndefined();
    expect(resetProviderOptions(caps, selection, reported)).toEqual([
      { id: "depth", value: "low" },
    ]);
    expect(getDescriptorStringValue(descriptor, selection, reported)).toBe("persistent");
  });
});
