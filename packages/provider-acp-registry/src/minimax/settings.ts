import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  ProviderDriverKind,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const miniMaxDriverKind = ProviderDriverKind.make("minimaxCode");

export const MiniMaxCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "mcode", clearWhenEmpty: "omit" },
      }),
    ),
    region: Schema.Literals(["existing", "global", "cn"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("existing")),
      Schema.annotateKey({
        title: "Account region",
        description: "Keep the CLI's saved region or choose the region where you signed up.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "existing", label: "Use saved CLI region" },
            { value: "global", label: "International" },
            { value: "cn", label: "China" },
          ],
        },
      }),
    ),
    billing: Schema.Literals(["subscription", "api"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("subscription")),
      Schema.annotateKey({
        title: "Billing",
        description:
          "Must match the active source in mcode. M Plan shares quota across tools and may use purchased Credits after quota runs out; official M Plan includes M4, DeepSeek V4.1 Flash (weekly only), M3.1 Flash (five hours + week), H3 Image and speech, with no video. API usage may incur separate charges.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "subscription", label: "MiniMax account (M Plan)" },
            { value: "api", label: "API key configured in mcode" },
          ],
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["region", "billing", "binaryPath"] },
);
export type MiniMaxCodeSettings = typeof MiniMaxCodeSettings.Type;
