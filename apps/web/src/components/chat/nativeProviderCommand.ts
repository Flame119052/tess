import type { ProviderInstanceConfig } from "@t3tools/contracts";

type NativeProvider = "minimaxCode" | "nexus";
type Catalog = readonly { slug: string; isCustom?: boolean }[];

export function nativeProviderPrefix(
  provider: NativeProvider,
  instance: ProviderInstanceConfig | undefined,
) {
  if (
    !instance ||
    instance.driver !== provider ||
    instance.enabled === false ||
    instance.environment?.length
  )
    return null;
  const config = instance.config;
  if (config != null && typeof config !== "object") return null;
  if (config && "enabled" in config && config.enabled === false) return null;
  if (provider === "nexus") return "env -u FIREWORKS_API_KEY -u NEXUS_API_KEY nexus";
  if (config && "binaryPath" in config && config.binaryPath && config.binaryPath !== "mcode")
    return null;
  const region = config && "region" in config ? config.region : "existing";
  const regionFlag =
    region === "cn" ? " MAVIS_REGION=cn" : region === "global" ? " MAVIS_REGION=en" : "";
  return (
    "env -u MCODE_PROVIDER_API_KEY -u MINIMAX_API_KEY -u MINIMAX_TOKEN_PLAN_KEY" +
    regionFlag +
    " mcode"
  );
}

const workerPattern = /^minimax\/[A-Za-z0-9][A-Za-z0-9._:@+/-]*(?:#[A-Za-z0-9._+-]+)?$/;
export function miniMaxAdvisors(models: Catalog) {
  return [
    ...new Set(
      models.flatMap(({ slug, isCustom }) =>
        !isCustom && workerPattern.test(slug) ? [slug.replace(/#.*$/, "")] : [],
      ),
    ),
  ];
}

export function nativeProviderCommand(input: {
  provider: NativeProvider;
  instance: ProviderInstanceConfig | undefined;
  model: string;
  models: Catalog;
  action: string;
  advisor: string;
  ptc: boolean;
  lightweight: boolean;
}) {
  const { provider, instance, model, models, action, advisor } = input;
  const prefix = nativeProviderPrefix(provider, instance);
  if (!prefix) return null;
  const listed = models.some((entry) => !entry.isCustom && entry.slug === model);
  if (provider === "nexus") {
    if (action === "status") return prefix + " opencode status";
    if (action === "off") return prefix + " opencode off";
    if (action === "router") return prefix + " auto";
    if (action === "setup") return prefix + " opencode";
    if (
      action !== "model" ||
      !listed ||
      !/^nexus-fireworks\/[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/.test(model)
    )
      return null;
    return prefix + " opencode --model " + model.slice("nexus-fireworks/".length);
  }
  if (action === "plugins") return prefix + " plugin";
  if (action !== "session" || !listed || !workerPattern.test(model)) return null;
  if (advisor !== "off" && !miniMaxAdvisors(models).includes(advisor)) return null;
  return (
    prefix +
    " --model " +
    model +
    " --advisor " +
    advisor +
    (input.ptc ? " --ptc" : "") +
    (input.lightweight ? " --mode lightweight" : "")
  );
}
