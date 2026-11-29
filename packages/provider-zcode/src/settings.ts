import {
  CustomModelSetting,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ZCODE_DEFAULT_MODEL = "GLM-5.4";

export const ZCodeSettings = makeProviderSettingsSchema(
  {
    // ZCode is opt-in: enabling it must never make another provider's account or plan billable.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("zcode-acp-server").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Optional path to zcode-acp-server or the zcode-acp-startplan launcher. Leave empty to auto-detect.",
        providerSettingsForm: { placeholder: "zcode-acp-server", clearWhenEmpty: "omit" },
      }),
    ),
    defaultModel: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(ZCODE_DEFAULT_MODEL)),
      Schema.annotateKey({
        title: "Default model",
        description: "Z.ai Start Plan model new ZCode threads use.",
        providerSettingsForm: { placeholder: ZCODE_DEFAULT_MODEL },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "defaultModel"],
  },
);
export type ZCodeSettings = typeof ZCodeSettings.Type;
