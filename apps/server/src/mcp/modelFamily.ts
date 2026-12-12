import type { PlacementChoice, PlacementMachine } from "./helperPlacement.ts";

const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude|opus|sonnet|haiku|fable/, "anthropic"],
  [/gpt|^o\d|codex|chatgpt/, "openai"],
  [/gemini|gemma/, "google"],
  [/grok/, "xai"],
  [/^swe-|devin/, "cognition"],
  [/kimi/, "moonshot"],
  [/glm/, "zhipu"],
  [/qwen/, "alibaba"],
  [/deepseek/, "deepseek"],
  [/mistral|devstral|codestral|magistral/, "mistral"],
  [/composer/, "cursor"],
  [/llama/, "meta"],
];

/** Who trained a model, from its slug; null when the slug does not say, as for "auto". */
export function modelFamily(model: string): string | null {
  const slug = model.toLowerCase().split("/").at(-1) ?? "";
  return FAMILIES.find(([pattern]) => pattern.test(slug))?.[1] ?? null;
}

/**
 * Models a reviewer may run on: a different provider and family from the author's that some
 * machine offers, the user's favorites first. A model whose family is unknown never reviews, and
 * an author of unknown family gets none, since either may share the other's family.
 */
export function reviewerChoices(
  authorModel: string,
  authorDriver: string,
  machines: ReadonlyArray<PlacementMachine>,
): ReadonlyArray<PlacementChoice> {
  const author = modelFamily(authorModel);
  if (author === null) return [];
  const favorites: Array<PlacementChoice> = [];
  const others: Array<PlacementChoice> = [];
  const seen = new Set<string>();
  for (const machine of machines) {
    for (const provider of machine.providers) {
      if (
        provider.driverKind === authorDriver ||
        !provider.canRunCrossProviderChildTask ||
        !provider.canRunChildTask
      )
        continue;
      for (const model of provider.models) {
        const family = modelFamily(model.id);
        if (family === null || family === author) continue;
        const key = `${provider.driverKind}\u0000${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        (model.favorite === true ? favorites : others).push({
          driverKind: provider.driverKind,
          model: model.id,
        });
      }
    }
  }
  return [...favorites, ...others];
}
