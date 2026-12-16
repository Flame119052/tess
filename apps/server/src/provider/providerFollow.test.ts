import { ProviderInstanceConfigMap, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { SIGN_IN_ON_THIS_MACHINE, followHostProviders } from "./providerFollow.ts";

const id = ProviderInstanceId.make("codex");
const decodeHost = Schema.decodeUnknownSync(ProviderInstanceConfigMap);

const host = decodeHost({
  [id]: {
    driver: "codex",
    enabled: true,
    environment: [
      {
        name: "OPENAI_API_KEY",
        value: "",
        sensitive: true,
        secret: { provider: "settings", reference: "openai-api-key" },
      },
      {
        name: "CODEX_REFRESH_TOKEN",
        value: "",
        sensitive: true,
        secret: { provider: "settings", reference: "codex-refresh" },
      },
    ],
    config: { model: "gpt-5.4", refreshToken: "do-not-copy", cookie: "session" },
  },
});

describe("followHostProviders", () => {
  it("follows enabled and model, keeps API key references, and drops refresh tokens", () => {
    const followed = followHostProviders(host);
    const instance = followed.instances[id];
    expect(instance?.enabled).toBe(true);
    expect(instance?.config).toEqual({ model: "gpt-5.4" });
    expect(instance?.environment?.map((variable) => variable.name)).toEqual(["OPENAI_API_KEY"]);
    expect(followed.signInOnThisMachine).toEqual([id]);
    expect(followed.signInLabel).toBe(SIGN_IN_ON_THIS_MACHINE);
  });

  it("lets this machine override the host's enabled flag", () => {
    const followed = followHostProviders(host, { [id]: { enabled: false } });
    expect(followed.instances[id]?.enabled).toBe(false);
  });

  it("does not copy literal tokens, passwords or sensitive-marked values", () => {
    const literalId = ProviderInstanceId.make("literal");
    const followed = followHostProviders(
      decodeHost({
        [literalId]: {
          driver: "codex",
          environment: [
            { name: "OPENAI_API_KEY", value: "sk-literal-secret" },
            { name: "MY_PASSWORD", value: "hunter2" },
            { name: "CUSTOM_VALUE", value: "marked-sensitive", sensitive: true },
            { name: "AUTH_TOKEN", value: "auth-literal" },
            { name: "PLAIN_FLAG", value: "1" },
            { name: "REGION", value: "eu" },
          ],
          config: { model: "gpt-5.4", apiToken: "do-not-copy" },
        },
      }),
    );
    const instance = followed.instances[literalId];
    expect(instance?.environment).toEqual([
      { name: "PLAIN_FLAG", value: "1", sensitive: false },
      { name: "REGION", value: "eu", sensitive: false },
    ]);
    expect(instance?.config).toEqual({ model: "gpt-5.4" });
    expect(followed.signInOnThisMachine).toEqual([literalId]);
  });

  it("keeps portable API key markers and references in config and drops literal credentials", () => {
    const redactedId = ProviderInstanceId.make("redacted");
    const referenceId = ProviderInstanceId.make("reference");
    const literalId = ProviderInstanceId.make("literal-config");
    const reference = { provider: "settings", reference: "opendesign-api-key" };
    const followed = followHostProviders(
      decodeHost({
        [redactedId]: {
          driver: "opendesign",
          config: {
            apiKey: SECRET_REDACTED,
            refreshToken: SECRET_REDACTED,
            modelId: "fixture-model",
          },
        },
        [referenceId]: {
          driver: "opendesign",
          config: { apiKey: reference },
        },
        [literalId]: {
          driver: "opendesign",
          config: { apiKey: "literal-key-that-must-not-travel" },
        },
      }),
    );
    expect(followed.instances[redactedId]?.config).toEqual({
      apiKey: SECRET_REDACTED,
      modelId: "fixture-model",
    });
    expect(followed.instances[referenceId]?.config).toEqual({ apiKey: reference });
    expect(followed.instances[literalId]?.config).toBeUndefined();
    expect(JSON.stringify(followed.instances)).not.toContain("literal-key-that-must-not-travel");
  });

  it("carries the linked-machine sync opt-out so it survives replication", () => {
    const optOutId = ProviderInstanceId.make("optout");
    const followed = followHostProviders(
      decodeHost({
        [id]: { driver: "codex", enabled: true },
        [optOutId]: { driver: "opencode", syncToLinkedMachines: false },
      }),
    );
    expect(followed.instances[id]?.syncToLinkedMachines).toBeUndefined();
    expect(followed.instances[optOutId]?.syncToLinkedMachines).toBe(false);
  });

  it("keeps an API key reference but flags sign-in because the secret stays on the host", () => {
    const refId = ProviderInstanceId.make("refonly");
    const vaultId = ProviderInstanceId.make("vaultonly");
    const followed = followHostProviders(
      decodeHost({
        [refId]: {
          driver: "codex",
          environment: [
            {
              name: "OPENAI_API_KEY",
              value: "",
              sensitive: true,
              secret: { provider: "settings", reference: "openai-api-key" },
            },
          ],
        },
        [vaultId]: {
          driver: "codex",
          environment: [
            {
              name: "VAULT_THING",
              value: "",
              sensitive: true,
              secret: { provider: "settings", reference: "vault-thing" },
            },
          ],
        },
      }),
    );
    expect(followed.instances[refId]?.environment?.map((variable) => variable.name)).toEqual([
      "OPENAI_API_KEY",
    ]);
    expect(followed.instances[vaultId]?.environment).toBeUndefined();
    expect(followed.signInOnThisMachine).toEqual(expect.arrayContaining([refId, vaultId]));
  });
});
