import { acceptsSecretReference, isSecretSetting, settingsSecretLiteral } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { decodeMistralSettings, MistralSettings } from "./settings.ts";

describe("Mistral settings", () => {
  it("decodes without an API key, so a Vibe sign-in needs no key", () => {
    expect(decodeMistralSettings({})).toEqual({
      enabled: false,
      binaryPath: "",
      apiKey: "",
      customModels: [],
    });
  });

  it("keeps an API key the user typed, as a secret the form masks", () => {
    expect(decodeMistralSettings({ enabled: true, apiKey: "sk-fixture" })).toMatchObject({
      enabled: true,
      apiKey: "sk-fixture",
    });
    expect(settingsSecretLiteral(decodeMistralSettings({ apiKey: "sk-fixture" }).apiKey)).toBe(
      "sk-fixture",
    );
    const fields = Schema.Struct(MistralSettings.fields);
    expect(isSecretSetting(fields.fields.apiKey)).toBe(true);
    expect(acceptsSecretReference(fields.fields.apiKey)).toBe(true);
    expect(Schema.resolveAnnotationsKey(fields.fields.apiKey)).toMatchObject({
      title: "API key",
      description: "Optional. A Mistral Admin API key adds your API spending to Usage.",
      providerSettingsForm: { control: "password" },
    });
  });

  it("accepts a secret reference, which reads as no literal until it is resolved", () => {
    const reference = { provider: "onepassword", reference: "op://Private/Mistral/api-key" };
    const settings = decodeMistralSettings({ apiKey: reference });
    expect(settings.apiKey).toEqual(reference);
    expect(settingsSecretLiteral(settings.apiKey)).toBe("");
  });
});
