import { CustomModelSetting, makeProviderSettingsSchema, TrimmedString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DevinSettings = makeProviderSettingsSchema(
  {
    // Off by default: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // Empty finds ~/.local/bin/devin-pool, then the newest ~/.t3/tools/devin build,
    // then ~/.local/bin/devin, then `devin` on PATH.
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Optional. Path to the Devin CLI or a wrapper such as devin-pool. Leave empty to find it automatically.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "omit" },
      }),
    ),
    accountsDirectory: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Pooled accounts folder",
        description:
          "Optional. Folder of devin-cli-proxy account files whose usage limits are shown. Leave empty for ~/.config/devin-cli-proxy/accounts.",
        providerSettingsForm: {
          placeholder: "~/.config/devin-cli-proxy/accounts",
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
    order: ["binaryPath", "accountsDirectory"],
  },
);
export type DevinSettings = typeof DevinSettings.Type;
