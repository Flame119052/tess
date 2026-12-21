// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let Tess spawn the server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "serverUrl", "serverPassword"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const OpenDesignModelId = TrimmedString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/),
);

export const OpenDesignSettings = makeProviderSettingsSchema(
  {
    enabled: OpenCodeSettings.fields.enabled,
    binaryPath: OpenCodeSettings.fields.binaryPath,
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description:
          "Use the API key from your OpenDesign Go workspace. Tess stores it separately on this machine.",
        providerSettingsForm: { control: "password", clearWhenEmpty: "omit" },
      }),
    ),
    modelId: Schema.Union([Schema.Literal(""), OpenDesignModelId]).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Model ID",
        description: "Paste a model ID from OpenDesign Go if Tess cannot load the catalog.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
  },
  { order: ["apiKey", "modelId", "binaryPath"] },
);
export type OpenDesignSettings = typeof OpenDesignSettings.Type;

// Nexus settings carry no key and no custom models: the person signs in with the Nexus CLI
// (Settings → Sharing & access on that machine) and runs `nexus opencode` there, which writes
// the `nexus-fireworks` route into their own OpenCode config. Tess only ever exposes Nexus Auto.
export const NexusSettings = makeProviderSettingsSchema(
  {
    enabled: OpenCodeSettings.fields.enabled,
    binaryPath: OpenCodeSettings.fields.binaryPath,
  },
  { order: ["binaryPath"] },
);
export type NexusSettings = typeof NexusSettings.Type;
