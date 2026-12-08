import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ProviderInstanceEnvironmentVariable,
  runtimeDriverKindLabel,
} from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});


describe("runtimeDriverKindLabel", () => {
  it.each([
    ["claudeAgent", "Claude Code"],
    ["acpRegistry", "ACP registry"],
    ["cli_subprocess", "CLI subprocess"],
    ["hostedRuntime", "Hosted runtime"],
  ] as const)('names %s as %s', (kind, label) => {
    expect(runtimeDriverKindLabel(kind)).toBe(label);
  });
});
