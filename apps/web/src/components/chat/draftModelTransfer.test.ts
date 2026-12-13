import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  expectedComposerSelectionMatches,
  modelSelectionForProviderDispatch,
  planAutomaticDraftModelTransfer,
} from "./draftModelTransfer";

const codex = ProviderInstanceId.make("codex");
const codexWork = ProviderInstanceId.make("codex-work");
const driver = ProviderDriverKind.make("codex");
const shown = createModelSelection(codex, "model-y", [{ id: "reasoningEffort", value: "high" }]);

describe("planAutomaticDraftModelTransfer", () => {
  it("writes the shown selection over a non-explicit stale seed", () => {
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codexWork,
          modelSelectionByProvider: { [codexWork]: createModelSelection(codexWork, "model-x") },
        },
        moved: true,
        selection: shown,
      }),
    ).toEqual({ type: "write", selection: shown });
  });

  it("keeps an explicit pin that already is the shown selection", () => {
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codex,
          modelSelectionByProvider: {
            [codex]: createModelSelection(codex, "model-y", [
              { id: "reasoningEffort", value: "high" },
            ]),
          },
          modelSelectionExplicit: true,
        },
        moved: true,
        selection: shown,
      }),
    ).toEqual({ type: "keep", selection: shown });
  });

  it("compares an explicit pin by what its provider would dispatch", () => {
    const rawPin = createModelSelection(codex, "model-y");
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codex,
          modelSelectionByProvider: { [codex]: rawPin },
          modelSelectionExplicit: true,
        },
        moved: true,
        selection: shown,
        normalizeExplicitPin: (pin) => (pin === rawPin ? shown : null),
      }),
    ).toEqual({ type: "keep", selection: shown });
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codex,
          modelSelectionByProvider: { [codex]: rawPin },
          modelSelectionExplicit: true,
        },
        moved: true,
        selection: shown,
        normalizeExplicitPin: () => null,
      }),
    ).toEqual({ type: "refuse" });
  });

  it("refuses a move when the explicit pin's options are not the shown ones", () => {
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codex,
          modelSelectionByProvider: {
            [codex]: createModelSelection(codex, "model-y", [
              { id: "reasoningEffort", value: "xhigh" },
            ]),
          },
          modelSelectionExplicit: true,
        },
        moved: true,
        selection: shown,
      }),
    ).toEqual({ type: "refuse" });
  });

  it("refuses a move that would revive a different explicit pin", () => {
    expect(
      planAutomaticDraftModelTransfer({
        draft: {
          activeProvider: codexWork,
          modelSelectionByProvider: { [codexWork]: createModelSelection(codexWork, "model-x") },
          modelSelectionExplicit: true,
        },
        moved: true,
        selection: shown,
      }),
    ).toEqual({ type: "refuse" });
  });

  it("does nothing without a move or for a multiple-model send", () => {
    for (const input of [
      { moved: false, selection: shown },
      { moved: true, selection: null },
    ]) {
      expect(planAutomaticDraftModelTransfer({ draft: null, ...input })).toEqual({ type: "none" });
    }
  });
});

describe("modelSelectionForProviderDispatch", () => {
  const models = [
    {
      slug: "model-y",
      name: "model-y",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            type: "select" as const,
            id: "reasoningEffort",
            label: "Reasoning",
            currentValue: "high",
            options: [{ id: "high", label: "High", isDefault: true }],
          },
        ],
      },
    },
  ];

  it("keeps only options the destination model can dispatch", () => {
    expect(
      modelSelectionForProviderDispatch({ provider: driver, models, selection: shown }),
    ).toEqual(shown);
    const unsupported = createModelSelection(codex, "model-y", [
      { id: "reasoningEffort", value: "xhigh" },
    ]);
    expect(
      modelSelectionForProviderDispatch({ provider: driver, models, selection: unsupported }),
    ).not.toEqual(unsupported);
  });

  it("refuses when the destination adds an implicit option the source did not send", () => {
    const withFastMode = [
      {
        ...models[0]!,
        capabilities: {
          optionDescriptors: [
            ...models[0]!.capabilities.optionDescriptors,
            { type: "boolean" as const, id: "fastMode", label: "Fast mode" },
          ],
        },
      },
    ];
    const withoutImplicitFastMode = createModelSelection(codex, "model-y");
    expect(
      modelSelectionForProviderDispatch({
        provider: driver,
        models: withFastMode,
        selection: withoutImplicitFastMode,
      }),
    ).not.toEqual(withoutImplicitFastMode);
  });
});

describe("expectedComposerSelectionMatches", () => {
  it("compares driver, account, model and options exactly", () => {
    const expected = { provider: driver, modelSelection: shown };
    expect(
      expectedComposerSelectionMatches(expected, { provider: driver, modelSelection: shown }),
    ).toBe(true);
    expect(
      expectedComposerSelectionMatches(expected, {
        provider: driver,
        modelSelection: createModelSelection(codex, "model-y", [
          { id: "reasoningEffort", value: "high" },
        ]),
      }),
    ).toBe(true);
    expect(
      expectedComposerSelectionMatches(expected, {
        provider: driver,
        modelSelection: createModelSelection(codex, "model-y"),
      }),
    ).toBe(false);
    expect(
      expectedComposerSelectionMatches(expected, {
        provider: driver,
        modelSelection: createModelSelection(codexWork, "model-y", shown.options),
      }),
    ).toBe(false);
    expect(
      expectedComposerSelectionMatches(expected, {
        provider: ProviderDriverKind.make("opencode"),
        modelSelection: shown,
      }),
    ).toBe(false);
  });

  it("requires an actual selection when one was carried", () => {
    expect(
      expectedComposerSelectionMatches({ provider: driver, modelSelection: shown }, null),
    ).toBe(false);
    expect(expectedComposerSelectionMatches(null, null)).toBe(true);
  });
});
