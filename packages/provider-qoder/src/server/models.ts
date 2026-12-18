import type {
  ModelCapabilities,
  ProviderCreditRate,
  ServerProviderModel,
} from "@t3tools/contracts";
import { buildSelectOptionDescriptor } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const QODER_MODEL_CONFIG_ID = "model";
/** Qoder 1.1.114 `reasoning_effort` select, category `thought_level`, offered per model. */
export const QODER_EFFORT_CONFIG_ID = "reasoning_effort";
/** Qoder's documented default tier (`qodercli --model auto`). */
const QODER_FALLBACK_MODEL = "auto";

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export function qoderEffortCapabilities(
  efforts: ReadonlyArray<string>,
  defaultEffort: string | undefined,
): ModelCapabilities {
  if (efforts.length === 0) return EMPTY_CAPABILITIES;
  // Keyed by Qoder's own option id, so the shared ACP option loop writes it unchanged.
  return createModelCapabilities({
    optionDescriptors: [
      {
        ...buildSelectOptionDescriptor({
          id: QODER_EFFORT_CONFIG_ID,
          label: "Reasoning",
          options: efforts.map((effort) => ({
            value: effort,
            label: EFFORT_LABELS[effort] ?? effort,
            isDefault: effort === (defaultEffort ?? efforts[0]),
          })),
        }),
        role: "reasoning" as const,
      },
    ],
  });
}

export const QODER_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: QODER_FALLBACK_MODEL,
    name: "Auto",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

/**
 * Reads `qodercli --list-models`: a `MODEL` header line, then one model id per line.
 * Anything else (signed out prints a sentence and exits 1) yields no list.
 */
export function parseQoderListModels(
  output: { readonly code: number; readonly stdout: string } | undefined,
): ReadonlyArray<string> | undefined {
  if (output === undefined || output.code !== 0) return undefined;
  const lines = output.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines[0]?.toUpperCase() !== "MODEL") return undefined;
  const ids = lines.slice(1).filter((line) => /^\S+$/.test(line));
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}

/**
 * Model metadata Qoder writes into an ACP model's description, e.g.
 * `Reasoning · Vision · New · 0.50x Credit` or `Vision · Free` (Qoder 1.1.114).
 */
export interface QoderAcpModelTraits {
  readonly reasoning: boolean;
  readonly vision: boolean;
  readonly isNew: boolean;
  readonly isFree: boolean;
  readonly priceFactor: number | undefined;
}

const CREDIT_TRAIT = /^(\d+(?:\.\d+)?)x Credit$/;

export function parseQoderAcpModelDescription(
  description: string | null | undefined,
): QoderAcpModelTraits {
  const traits = (description ?? "")
    .split("·")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const credit = traits.map((trait) => CREDIT_TRAIT.exec(trait)).find((match) => match !== null);
  const priceFactor = credit ? Number(credit[1]) : undefined;
  return {
    reasoning: traits.includes("Reasoning"),
    vision: traits.includes("Vision"),
    isNew: traits.includes("New"),
    isFree: traits.includes("Free"),
    priceFactor:
      priceFactor !== undefined && Number.isFinite(priceFactor) ? priceFactor : undefined,
  };
}

/** Qoder marks its default model's name with ` (default)`. */
export function stripQoderDefaultSuffix(name: string): { name: string; isDefault: boolean } {
  const match = /^(.*\S)\s+\(default\)$/.exec(name.trim());
  return match
    ? { name: match[1] ?? name, isDefault: true }
    : { name: name.trim(), isDefault: false };
}

/** The credit rate an ACP model description reports; nothing reported means no rate. */
export function qoderCreditRateFromAcp(
  traits: QoderAcpModelTraits,
  checkedAt: string,
): ProviderCreditRate | undefined {
  if (!traits.isFree && traits.priceFactor === undefined) return undefined;
  return {
    checkedAt,
    ...(traits.priceFactor === undefined ? {} : { priceFactor: traits.priceFactor }),
    ...(traits.isFree ? { isFree: true } : {}),
  };
}

const LocalizedText = Schema.Record(Schema.String, Schema.String);
const Factor = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** Fields Tess reads from the SDK model catalog. */
export const QoderModelInfo = Schema.Struct({
  value: Schema.String,
  modelId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  isDefault: Schema.optional(Schema.Boolean),
  isEnabled: Schema.optional(Schema.Boolean),
  isNew: Schema.optional(Schema.Boolean),
  isFree: Schema.optional(Schema.Boolean),
  isReasoning: Schema.optional(Schema.Boolean),
  isVl: Schema.optional(Schema.Boolean),
  priceFactor: Schema.optional(Factor),
  originalPriceFactor: Schema.optional(Factor),
  efforts: Schema.optional(Schema.Array(Schema.String)),
  defaultEffort: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  promotion: Schema.optional(
    Schema.Struct({
      active: Schema.Boolean,
      badge: Schema.optional(LocalizedText),
      discount_factor: Schema.optional(Factor),
      before_promotion_price_factor: Schema.optional(Factor),
      timezone: Schema.optional(Schema.String),
      window_start: Schema.optional(Schema.String),
      window_end: Schema.optional(Schema.String),
    }),
  ),
});
export type QoderModelInfo = typeof QoderModelInfo.Type;
const decodeQoderModelInfo = Schema.decodeUnknownOption(QoderModelInfo);

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

function qoderCreditRateFromModelInfo(
  model: QoderModelInfo,
  checkedAt: string,
): ProviderCreditRate | undefined {
  const isFree = model.isFree === true || model.tags?.includes("limited_time_free") === true;
  const promotion = model.promotion;
  const badge = nonEmpty(promotion?.badge?.en ?? Object.values(promotion?.badge ?? {})[0]);
  const windowStart = nonEmpty(promotion?.window_start);
  const windowEnd = nonEmpty(promotion?.window_end);
  const timezone = nonEmpty(promotion?.timezone);
  if (
    model.priceFactor === undefined &&
    model.originalPriceFactor === undefined &&
    !isFree &&
    promotion === undefined
  ) {
    return undefined;
  }
  return {
    checkedAt,
    ...(model.priceFactor === undefined ? {} : { priceFactor: model.priceFactor }),
    ...(model.originalPriceFactor === undefined
      ? {}
      : { originalPriceFactor: model.originalPriceFactor }),
    ...(isFree ? { isFree: true } : {}),
    ...(promotion === undefined
      ? {}
      : {
          promotion: {
            active: promotion.active,
            ...(promotion.discount_factor === undefined
              ? {}
              : { discountFactor: promotion.discount_factor }),
            ...(promotion.before_promotion_price_factor === undefined
              ? {}
              : { beforePromotionPriceFactor: promotion.before_promotion_price_factor }),
            ...(windowStart === undefined ? {} : { windowStart }),
            ...(windowEnd === undefined ? {} : { windowEnd }),
            ...(timezone === undefined ? {} : { timezone }),
            ...(badge === undefined ? {} : { badge }),
          },
        }),
  };
}

/**
 * The signed-in model catalog returned by the SDK. Disabled
 * entries and BYOK models (which spend the user's own key, not Credits) are left out.
 */
export function qoderModelsFromModelInfo(
  models: ReadonlyArray<unknown>,
  checkedAt: string,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  return models.flatMap((raw) => {
    const model = Option.getOrUndefined(decodeQoderModelInfo(raw));
    if (model === undefined || model.isEnabled === false) return [];
    if (model.source !== undefined && model.source !== "system") return [];
    const slug = nonEmpty(model.value);
    if (slug === undefined || seen.has(slug)) return [];
    seen.add(slug);
    const creditRate = qoderCreditRateFromModelInfo(model, checkedAt);
    return [
      {
        slug,
        name: nonEmpty(model.displayName) ?? slug,
        isCustom: false,
        ...(model.isDefault === true ? { isDefault: true } : {}),
        ...(model.isNew === true ? { badge: "new" as const } : {}),
        ...(creditRate === undefined ? {} : { creditRate }),
        capabilities: qoderEffortCapabilities(model.efforts ?? [], model.defaultEffort),
      } satisfies ServerProviderModel,
    ];
  });
}

/** Models named by `--list-models` only; no metadata is known for them yet. */
export function qoderModelsFromIds(ids: ReadonlyArray<string>): ReadonlyArray<ServerProviderModel> {
  return ids.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    ...(slug === QODER_FALLBACK_MODEL ? { isDefault: true } : {}),
    capabilities: EMPTY_CAPABILITIES,
  }));
}

export function normalizeQoderModelMatchKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "");
}

type SelectConfigOption = Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>;

export function findQoderModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): SelectConfigOption | undefined {
  return configOptions.find(
    (option): option is SelectConfigOption =>
      option.type === "select" &&
      (option.id === QODER_MODEL_CONFIG_ID || option.category === "model"),
  );
}

/**
 * Resolves a requested Qoder model (canonical wire id or saved `--list-models` display name,
 * e.g. `"MiniMax-M4"` -> `"mmodel_latest"`) against the live ACP session's advertised options.
 * Returns undefined when no live choice matches (never silently falls back to `auto`).
 */
export function resolveQoderWireModelId(input: {
  readonly requested: string;
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly modelState: EffectAcpSchema.SessionModelState | null | undefined;
  readonly customModels?: ReadonlyArray<string>;
}): string | undefined {
  const requested = input.requested.trim();
  if (requested.length === 0) return undefined;

  const modelOption = findQoderModelConfigOption(input.configOptions);
  const choices: Array<{ readonly id: string; readonly name: string }> =
    modelOption !== undefined
      ? modelOption.options
          .flatMap((entry) => ("value" in entry ? [entry] : entry.options))
          .map((choice) => ({ id: choice.value, name: choice.name }))
      : (input.modelState?.availableModels ?? []).map((model) => ({
          id: model.modelId,
          name: model.name,
        }));

  for (const choice of choices) {
    if (choice.id === requested) return choice.id;
  }
  const lowerRequested = requested.toLowerCase();
  for (const choice of choices) {
    if (choice.id.toLowerCase() === lowerRequested) return choice.id;
  }
  const normalizedRequested = normalizeQoderModelMatchKey(
    stripQoderDefaultSuffix(requested).name || requested,
  );
  if (normalizedRequested.length > 0) {
    let matchedId: string | undefined;
    for (const choice of choices) {
      const displayName = stripQoderDefaultSuffix(choice.name).name || choice.name;
      if (normalizeQoderModelMatchKey(displayName) !== normalizedRequested) continue;
      if (matchedId !== undefined && matchedId !== choice.id) return undefined;
      matchedId = choice.id;
    }
    if (matchedId !== undefined) return matchedId;
  }
  if (input.customModels?.includes(requested) === true) {
    return requested;
  }
  return undefined;
}
