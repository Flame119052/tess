import type { ModelSelection, ServerProviderModel } from "@t3tools/contracts";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";

export function getCodexReasoningOptionValue(
  modelSelection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel>,
  fallback?: string,
): string | undefined {
  const requested = getModelSelectionStringOptionValue(modelSelection, "reasoningEffort");
  const caps = models.find(({ slug }) => slug === modelSelection.model)?.capabilities;
  // Older servers and custom models can lack a catalog. Persistent always requires explicit support.
  if (!caps) return requested === "persistent" ? fallback : (requested ?? fallback);
  const descriptor = caps.optionDescriptors?.find(({ id }) => id === "reasoningEffort");
  if (descriptor?.type !== "select") return undefined;
  const supports = (value: string | undefined) => descriptor.options.some(({ id }) => id === value);
  if (supports(requested)) return requested;
  if (supports(fallback)) return fallback;
  return supports(descriptor.currentValue)
    ? descriptor.currentValue
    : descriptor.options.find((choice) => choice.isDefault)?.id;
}

export function getCodexServiceTierOptionValue(
  modelSelection: ModelSelection | null | undefined,
  models?: ReadonlyArray<ServerProviderModel>,
): string | undefined {
  const tier =
    getModelSelectionStringOptionValue(modelSelection, "serviceTier") ??
    (getModelSelectionBooleanOptionValue(modelSelection, "fastMode") === true ? "fast" : undefined);
  if (!tier) return undefined;
  const caps = models?.find(({ slug }) => slug === modelSelection?.model)?.capabilities;
  if (!caps) return tier;
  const descriptor = caps.optionDescriptors?.find(({ id }) => id === "serviceTier");
  return descriptor?.type === "select" && descriptor.options.some(({ id }) => id === tier)
    ? tier
    : undefined;
}
