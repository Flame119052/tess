import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceEnvironmentVariable, runtimeDriverKindLabel } from "./providerInstance.ts";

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
    ["claudeAgent", "Runs on this computer"],
    ["acpRegistry", "Connected app"],
    ["devin", "Runs in the cloud"],
    ["cli_subprocess", "Runs on this computer"],
    ["hostedRuntime", "Runs in the cloud"],
  ] as const)("names %s as %s", (kind, label) => {
    expect(runtimeDriverKindLabel(kind)).toBe(label);
  });

  it.each([
    ["local_command_runner", "Runs on this computer"],
    ["remote_runtime", "Runs in the cloud"],
    ["new_mcp_driver", "Connected app"],
    ["mcp", "Connected app"],
    ["", "Connected app"],
  ] as const)("labels unknown kind %s as %s", (kind, label) => {
    expect(runtimeDriverKindLabel(kind)).toBe(label);
  });

  it("never exposes snake_case, camelCase, acronyms, or runtime jargon", () => {
    for (const kind of [
      "cli_subprocess",
      "hostedRuntime",
      "new_mcp_driver",
      "websocket_acp_runtime",
      "futureCLIAdapter",
    ]) {
      const label = runtimeDriverKindLabel(kind);
      expect(["Runs on this computer", "Runs in the cloud", "Connected app"]).toContain(label);
    }
  });
});
