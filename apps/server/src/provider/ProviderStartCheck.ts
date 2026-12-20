import type { ModelSelection, ServerProvider } from "@t3tools/contracts";
import { CURSOR_PREPAID_CREDIT_WINDOW_ID, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { advertisedModel, type ProviderBlocksService, ProviderBlocks } from "./ProviderBlocks.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** A helper started on a signed-out provider or a used-up model fails only once it runs. */
export function helperStartRefusal(
  provider: ServerProvider,
  model: string,
  now: number,
  blocks: Pick<ProviderBlocksService, "find">,
): string | undefined {
  const name = provider.displayName ?? provider.instanceId;
  if (!provider.enabled)
    return `${name} is turned off on this machine. Turn it on in Settings, or pick another provider.`;
  if (provider.checkIssue === "invalid")
    return provider.message ?? `${name} could not run on this machine.`;
  if (!provider.installed)
    return `${name} is not installed on this machine. Install it, or pick another provider.`;
  if (provider.auth.status === "unauthenticated") {
    return `${name} is signed out on this machine. ${provider.message ?? "Sign in again, then retry."}`;
  }
  const slug = advertisedModel(provider, model)?.slug ?? model;
  const learned =
    blocks.find(provider.instanceId, slug, now, provider) ??
    (slug !== model ? blocks.find(provider.instanceId, model, now) : undefined);
  if (learned !== undefined) {
    const until = DateTime.formatIso(DateTime.makeUnsafe(learned.until));
    return learned.kind === "signIn"
      ? `${name} could not sign in on this machine's last turn: ${learned.message} Sign in again and finish a turn on it, or pick another provider. Tess tries it again after ${until}.`
      : learned.resetKnown
        ? `${name} hit its limit for ${model} until ${until}: ${learned.message} Pick another provider or model, or start this after then.`
        : `${name} hit its limit for ${model}: ${learned.message} It named no reset time, so Tess tries it again after ${until}. Pick another provider or model meanwhile.`;
  }
  const window =
    exhaustedUsageWindow(provider, now, slug) ??
    (slug !== model ? exhaustedUsageWindow(provider, now, model) : undefined);
  if (window === undefined) return undefined;
  if (window.id === CURSOR_PREPAID_CREDIT_WINDOW_ID) {
    return `${name} won't start ${model}: Grok Build bills this model from prepaid credit. Pick a Grok, Composer, or Auto model, or another provider.`;
  }
  return window.resetsAt === undefined
    ? `${name} has used up its ${window.label} limit for ${model}. Pick another provider or model.`
    : `${name} has used up its ${window.label} limit for ${model} until ${window.resetsAt}. Pick another provider or model, or start this after then.`;
}

export interface ProviderStartCheckService {
  /** Why work on this selection would fail as soon as it starts; undefined when it can start. */
  readonly refusal: (selection: ModelSelection) => Effect.Effect<string | undefined>;
}

/** Without the live layer everything may start, which is what tests and the CLI want. */
export class ProviderStartCheck extends Context.Reference<ProviderStartCheckService>(
  "t3/provider/ProviderStartCheck",
  { defaultValue: () => ({ refusal: () => Effect.undefined }) },
) {}

export const layer = Layer.effect(
  ProviderStartCheck,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const blocks = yield* ProviderBlocks;
    return {
      refusal: Effect.fn("ProviderStartCheck.refusal")(function* (selection: ModelSelection) {
        const provider = (yield* registry.getProviders).find(
          (candidate) => candidate.instanceId === selection.instanceId,
        );
        if (provider === undefined) return undefined;
        const now = yield* Clock.currentTimeMillis;
        return helperStartRefusal(provider, selection.model, now, blocks);
      }),
    } satisfies ProviderStartCheckService;
  }),
);
