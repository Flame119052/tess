import {
  ProviderInstanceConfigMap,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Shown where a credential cannot be copied onto this machine. */
export const SIGN_IN_ON_THIS_MACHINE = "Sign in on this machine";

const UNSAFE_NAME = /refresh|cookie|keychain|session/i;
const API_KEY_NAME = /(^|_)API_KEY$/i;
const KEPT_CONFIG_KEYS = new Set(["model", "modelId", "modelSelection"]);

export interface ProviderFollowOverride {
  readonly enabled?: boolean;
}

export interface ProviderFollow {
  readonly instances: ProviderInstanceConfigMap;
  readonly signInOnThisMachine: ReadonlyArray<string>;
  readonly signInLabel: typeof SIGN_IN_ON_THIS_MACHINE;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const keepVariable = (
  variable: ProviderInstanceEnvironmentVariable,
): { readonly keep: boolean; readonly signIn: boolean } => {
  if (UNSAFE_NAME.test(variable.name)) return { keep: false, signIn: true };
  const secret = typeof variable.value !== "string";
  if (secret && !API_KEY_NAME.test(variable.name)) return { keep: false, signIn: true };
  return { keep: true, signIn: false };
};

const safeConfig = (config: unknown): { readonly config: unknown; readonly signIn: boolean } => {
  if (!isRecord(config)) return { config: undefined, signIn: false };
  const kept: Record<string, unknown> = {};
  let signIn = false;
  for (const [key, value] of Object.entries(config)) {
    if (UNSAFE_NAME.test(key)) {
      signIn = true;
      continue;
    }
    if (KEPT_CONFIG_KEYS.has(key)) kept[key] = value;
  }
  return { config: Object.keys(kept).length === 0 ? undefined : kept, signIn };
};

const decodeInstances = Schema.decodeUnknownSync(ProviderInstanceConfigMap);

/** Host providers this machine may keep. API-key references stay; refresh tokens do not. */
export const followHostProviders = (
  host: ProviderInstanceConfigMap,
  overrides: Readonly<Record<string, ProviderFollowOverride>> = {},
): ProviderFollow => {
  const instances: Record<string, ProviderInstanceConfig> = {};
  const signIn = new Set<string>();
  for (const [id, instance] of Object.entries(host)) {
    const environment = instance.environment?.flatMap((variable) => {
      const decision = keepVariable(variable);
      if (decision.signIn) signIn.add(id);
      if (!decision.keep) return [];
      return [
        typeof variable.value === "string"
          ? variable
          : {
              name: variable.name,
              value: "",
              sensitive: true,
              secret: variable.value,
            },
      ];
    });
    const config = safeConfig(instance.config);
    if (config.signIn) signIn.add(id);
    const enabled = overrides[id]?.enabled ?? instance.enabled;
    instances[id] = {
      driver: instance.driver,
      ...(instance.displayName === undefined ? {} : { displayName: instance.displayName }),
      ...(instance.accentColor === undefined ? {} : { accentColor: instance.accentColor }),
      ...(environment === undefined || environment.length === 0 ? {} : { environment }),
      ...(enabled === undefined ? {} : { enabled }),
      ...(instance.usageAccess === undefined ? {} : { usageAccess: instance.usageAccess }),
      ...(config.config === undefined ? {} : { config: config.config }),
    };
  }
  return {
    instances: decodeInstances(instances),
    signInOnThisMachine: [...signIn],
    signInLabel: SIGN_IN_ON_THIS_MACHINE,
  };
};
