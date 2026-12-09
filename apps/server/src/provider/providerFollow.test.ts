import { ProviderInstanceId, type ProviderInstanceConfigMap } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { SIGN_IN_ON_THIS_MACHINE, followHostProviders } from "./providerFollow.ts";

const id = ProviderInstanceId.make("codex");

const host = {
  [id]: {
    driver: "codex",
    enabled: true,
    environment: [
      {
        name: "OPENAI_API_KEY",
        value: { provider: "settings", reference: "openai-api-key" },
        sensitive: true,
      },
      {
        name: "CODEX_REFRESH_TOKEN",
        value: { provider: "settings", reference: "codex-refresh" },
        sensitive: true,
      },
    ],
    config: { model: "gpt-5.4", refreshToken: "do-not-copy", cookie: "session" },
  },
} as ProviderInstanceConfigMap;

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
});
