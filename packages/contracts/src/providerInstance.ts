import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

const PROVIDER_SLUG_MAX_CHARS = 64;
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const slugSchema = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_SLUG_MAX_CHARS),
  Schema.isPattern(PROVIDER_SLUG_PATTERN),
);

export const ProviderDriverKind = slugSchema.pipe(Schema.brand("ProviderDriverKind"));
export type ProviderDriverKind = typeof ProviderDriverKind.Type;

export const isProviderDriverKind = Schema.is(ProviderDriverKind);

const RUNS_ON_THIS_COMPUTER = "Runs on this computer";
const RUNS_IN_THE_CLOUD = "Runs in the cloud";
const CONNECTED_APP = "Connected app";

const DRIVER_KIND_LABELS: Readonly<Record<string, string>> = {
  acpRegistry: CONNECTED_APP,
  antigravity: CONNECTED_APP,
  claudeAgent: RUNS_ON_THIS_COMPUTER,
  codex: RUNS_ON_THIS_COMPUTER,
  cursor: RUNS_ON_THIS_COMPUTER,
  devin: RUNS_IN_THE_CLOUD,
  fx: RUNS_ON_THIS_COMPUTER,
  grok: RUNS_ON_THIS_COMPUTER,
  kiro: RUNS_ON_THIS_COMPUTER,
  mistral: RUNS_ON_THIS_COMPUTER,
  muse: RUNS_ON_THIS_COMPUTER,
  opendesign: RUNS_IN_THE_CLOUD,
  opencode: RUNS_ON_THIS_COMPUTER,
  pi: RUNS_ON_THIS_COMPUTER,
  cli_subprocess: RUNS_ON_THIS_COMPUTER,
  cliSubprocess: RUNS_ON_THIS_COMPUTER,
  hosted_runtime: RUNS_IN_THE_CLOUD,
  hostedRuntime: RUNS_IN_THE_CLOUD,
};

const CLOUD_RUNTIME_WORDS = new Set(["cloud", "hosted", "remote", "serverless"]);
const LOCAL_RUNTIME_WORDS = new Set([
  "binary",
  "cli",
  "command",
  "executable",
  "local",
  "process",
  "subprocess",
]);

/** A runtime or driver kind as plain words; never echo the wire value, which is internal. */
export function runtimeDriverKindLabel(kind: string): string {
  const known = DRIVER_KIND_LABELS[kind];
  if (known !== undefined) return known;
  const words = kind
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .split(" ")
    .filter((word) => word.length > 0);
  if (words.some((word) => CLOUD_RUNTIME_WORDS.has(word))) return RUNS_IN_THE_CLOUD;
  if (words.some((word) => LOCAL_RUNTIME_WORDS.has(word))) return RUNS_ON_THIS_COMPUTER;
  return CONNECTED_APP;
}

export const OPENDESIGN_DRIVER_KIND = ProviderDriverKind.make("opendesign");

export function nativeDriverForAcpRegistryAgent(agentId: unknown): "devin" | "mistral" | undefined {
  if (agentId === "devin") return "devin";
  if (agentId === "mistral" || agentId === "mistral-vibe") return "mistral";
  return undefined;
}

export const isRetiredAcpRegistryAgent = (agentId: unknown): boolean =>
  agentId === "zcode" ||
  agentId === "zcode-acp" ||
  nativeDriverForAcpRegistryAgent(agentId) !== undefined;

export const ProviderInstanceId = slugSchema.pipe(Schema.brand("ProviderInstanceId"));
export type ProviderInstanceId = typeof ProviderInstanceId.Type;

export const ProviderInstanceEnvironmentVariableName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ENVIRONMENT_VARIABLE_NAME_MAX_CHARS),
  Schema.isPattern(ENVIRONMENT_VARIABLE_NAME_PATTERN),
);
export type ProviderInstanceEnvironmentVariableName =
  typeof ProviderInstanceEnvironmentVariableName.Type;

const ProviderInstanceEnvironmentVariableValue = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.Union([Schema.String, SecretReference]),
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

// A reference is encoded beside an empty value so older servers and clients still decode it.
const StoredProviderInstanceEnvironmentVariable = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(SecretReference),
});

export const ProviderInstanceEnvironmentVariable = StoredProviderInstanceEnvironmentVariable.pipe(
  Schema.decodeTo(
    Schema.toType(ProviderInstanceEnvironmentVariableValue),
    SchemaTransformation.transform<
      typeof ProviderInstanceEnvironmentVariableValue.Type,
      typeof StoredProviderInstanceEnvironmentVariable.Type
    >({
      decode: ({ secret, ...variable }) =>
        secret === undefined ? variable : { ...variable, value: secret, sensitive: true },
      encode: ({ value, ...variable }) =>
        typeof value === "string"
          ? { ...variable, value }
          : { ...variable, value: "", secret: value },
    }),
  ),
);
export type ProviderInstanceEnvironmentVariable = typeof ProviderInstanceEnvironmentVariable.Type;

export const ProviderInstanceEnvironment = Schema.Array(ProviderInstanceEnvironmentVariable);
export type ProviderInstanceEnvironment = typeof ProviderInstanceEnvironment.Type;

/** What drivers receive: every secret reference has been read into a plain value. */
export type ResolvedProviderInstanceEnvironment = ReadonlyArray<
  Omit<ProviderInstanceEnvironmentVariable, "value"> & { readonly value: string }
>;

/** Whether T3 may read this provider's local usage files and sign-in. Unset means not asked yet. */
export const ProviderUsageAccess = Schema.Literals(["allowed", "denied"]);
export type ProviderUsageAccess = typeof ProviderUsageAccess.Type;

/** Drivers decode their own config; unknown-driver envelopes round-trip verbatim across versions. */
export const ProviderInstanceConfig = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optionalKey(ProviderInstanceEnvironment),
  enabled: Schema.optionalKey(Schema.Boolean),
  usageAccess: Schema.optionalKey(ProviderUsageAccess),
  config: Schema.optionalKey(Schema.Unknown),
});
export type ProviderInstanceConfig = typeof ProviderInstanceConfig.Type;

/** The user's answer recorded on an instance; a default instance with no entry gets one. */
export const withProviderUsageAccess = (
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  usageAccess: ProviderUsageAccess,
): ProviderInstanceConfig => ({ ...(instance ?? { driver }), usageAccess });

export const ProviderInstanceMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("upsert"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
    fromSync: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    operation: Schema.Literal("remove"),
    instanceId: ProviderInstanceId,
  }),
]);
export type ProviderInstanceMutation = typeof ProviderInstanceMutation.Type;

export const ProviderInstanceConfigMap = Schema.Record(ProviderInstanceId, ProviderInstanceConfig);
export type ProviderInstanceConfigMap = typeof ProviderInstanceConfigMap.Type;

/** Driver-kind ids keep stored selections routable without migration. */
export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(driver);
