import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { resolveModelPickerSelectedModel } from "./components/chat/ModelPickerContent";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { deriveEffectiveComposerModelState } from "./composerDraftStore";
import { getAppModelOptionsForInstance } from "./modelSelection";
import { deriveProviderInstanceEntries } from "./providerInstances";
import { hasRuntimeModelCatalog, keepsUnavailableModelOptions } from "./providerModels";

// Qoder lists display names (`MiniMax-M4`) but its live session selects wire ids (`mmodel_latest`).
const qoder = ProviderDriverKind.make("qoder");
const instanceId = ProviderInstanceId.make("qoder");
type Model = ServerProvider["models"][number];

const model = (slug: string, name: string, extra?: Partial<Model>): Model => ({
  slug,
  name,
  isCustom: false,
  capabilities: {},
  ...extra,
});
const auto = model("auto", "Auto");
const minimax = model("mmodel_latest", "MiniMax-M4", { aliases: ["MiniMax-M4"] });
const displayOnly = model("MiniMax-M4", "MiniMax-M4");

function qoderProvider(models: ReadonlyArray<Model>): ServerProvider {
  return {
    instanceId,
    driver: qoder,
    enabled: true,
    installed: true,
    version: "1.1.114",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-18T00:00:00.000Z",
    models: [...models],
    slashCommands: [],
    skills: [],
  };
}

/** The model the composer would send next, from a started thread or a draft. */
function nextSend(
  providers: ReadonlyArray<ServerProvider>,
  saved: string,
  input?: {
    readonly draft?: boolean;
    readonly options?: ReadonlyArray<{ id: string; value: string }>;
  },
) {
  const selection = createModelSelection(instanceId, saved, input?.options);
  return deriveEffectiveComposerModelState({
    threadStarted: input?.draft !== true,
    draft:
      input?.draft === true
        ? { activeProvider: instanceId, modelSelectionByProvider: { [instanceId]: selection } }
        : null,
    providers,
    selectedProvider: qoder,
    selectedInstanceId: instanceId,
    threadModelSelection: input?.draft === true ? null : selection,
    projectModelSelection: null,
    settings: DEFAULT_UNIFIED_SETTINGS,
  });
}

function pickerSelection(providers: ReadonlyArray<ServerProvider>, selected: string) {
  const entry = deriveProviderInstanceEntries(providers)[0]!;
  const options = getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entry, selected, {
    keepHiddenSelection: true,
  });
  return resolveModelPickerSelectedModel({ driverKind: qoder, model: selected, options });
}

describe("Qoder model selection across catalog refreshes", () => {
  it("treats Qoder's catalog as discovered at runtime", () => {
    expect(hasRuntimeModelCatalog(qoder)).toBe(true);
    expect(keepsUnavailableModelOptions(qoder, "mmodel_latest")).toBe(true);
  });

  it.each([
    ["an empty catalog", []],
    ["a catalog with only Auto", [auto]],
    ["a stale display-name catalog", [auto, displayOnly]],
  ])("keeps the thread's model for the next send through %s", (_name, models) => {
    const providers = [qoderProvider(models)];
    const state = nextSend(providers, "mmodel_latest");
    expect(state.selectedModel).toBe("mmodel_latest");
    expect(pickerSelection(providers, state.selectedModel)?.slug).toBe("mmodel_latest");
  });

  it("keeps a draft's model while the catalog is still empty", () => {
    expect(nextSend([qoderProvider([])], "mmodel_latest", { draft: true }).selectedModel).toBe(
      "mmodel_latest",
    );
  });

  it.each([
    ["its wire id", "mmodel_latest"],
    ["its saved display name", "MiniMax-M4"],
    ["its display name in another case", "minimax-m4"],
  ])("shows the canonical option for %s", (_name, saved) => {
    const providers = [qoderProvider([auto, minimax])];
    const state = nextSend(providers, saved);
    expect(state.selectedModel).toBe("mmodel_latest");
    const selected = pickerSelection(providers, state.selectedModel);
    expect(selected).toMatchObject({ slug: "mmodel_latest", name: "MiniMax-M4" });
    expect(selected?.isUnavailable).not.toBe(true);
  });

  it("resolves a saved display name to its option instead of the first option", () => {
    const options = [auto, minimax];
    expect(
      resolveModelPickerSelectedModel({ driverKind: qoder, model: "MiniMax-M4", options })?.slug,
    ).toBe("mmodel_latest");
  });

  it("prefers an exact id over another option's matching display name", () => {
    const options = [minimax, displayOnly];
    expect(
      resolveModelPickerSelectedModel({ driverKind: qoder, model: "MiniMax-M4", options })?.slug,
    ).toBe("MiniMax-M4");
  });

  it("picks neither option when two share the display name the selection names", () => {
    const options = [
      auto,
      model("mmodel_latest", "MiniMax-M4"),
      model("mmodel_m4_fast", "MiniMax-M4"),
    ];
    expect(
      resolveModelPickerSelectedModel({ driverKind: qoder, model: "minimax-m4", options }),
    ).toBeUndefined();
  });

  it("does not turn an unknown model into Auto", () => {
    const options = [auto, minimax];
    expect(
      resolveModelPickerSelectedModel({ driverKind: qoder, model: "retired-model", options }),
    ).toBeUndefined();
    const state = nextSend([qoderProvider([auto, minimax])], "retired-model");
    expect(state.selectedModel).toBe("retired-model");
  });

  it("keeps the thread's model options for the next send while the catalog is stale", () => {
    const providers = [qoderProvider([auto, displayOnly])];
    const state = nextSend(providers, "mmodel_latest", {
      options: [{ id: "reasoning_effort", value: "max" }],
    });
    expect(state.selectedModel).toBe("mmodel_latest");
    const dispatch = getComposerProviderState({
      provider: qoder,
      model: state.selectedModel,
      models: providers[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });
    expect(dispatch.modelOptionsForDispatch).toEqual([{ id: "reasoning_effort", value: "max" }]);
  });

  it("keeps the canonical model through the display-only listing Qoder reports before its session", () => {
    const providers = [qoderProvider([model("Auto", "Auto"), displayOnly])];
    const state = nextSend(providers, "mmodel_latest");
    expect(state.selectedModel).toBe("mmodel_latest");
    expect(pickerSelection(providers, state.selectedModel)?.slug).toBe("mmodel_latest");
  });
});
