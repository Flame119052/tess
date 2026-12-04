import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import { refreshMistralCatalog } from "./local.ts";

const catalogResponse = (models: ReadonlyArray<unknown>): Response =>
  new Response(JSON.stringify({ models }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: id.toUpperCase(),
  ...extra,
});

describe("refreshMistralCatalog", () => {
  it("follows Mistral's catalog: a new model appears and a retired one is gone", async () => {
    const requested: Array<{ url: string; authorization: string | null }> = [];
    const models = await refreshMistralCatalog({
      apiKey: Redacted.make("sk-fixture"),
      activeModel: "mistral-large-5-0",
      fetch: async (input, init) => {
        requested.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("Authorization"),
        });
        return catalogResponse([
          entry("mistral-large-5-0", { label: "Mistral Large 5", recommended: false }),
          entry("zai-glm-5-3", { aliases: ["glm-5-3"], parameters: { reasoning: ["low", "max"] } }),
        ]);
      },
    });

    assert.deepEqual(
      models?.map((model) => model.slug),
      ["mistral-large-5-0", "zai-glm-5-3"],
    );
    assert.isFalse(models?.some((model) => model.slug === "mistral-medium-latest"));
    assert.deepEqual(models?.[1]?.aliases, ["glm-5-3"]);
    assert.isTrue(models?.[0]?.isDefault);
    assert.isFalse(models?.[1]?.isDefault);
    assert.deepEqual(requested, [
      {
        url: "https://api.mistral.ai/model-catalog?surface=vibe-code",
        authorization: "Bearer sk-fixture",
      },
    ]);
  });

  it("reads nothing back from a rejected or malformed catalog so the cached list survives", async () => {
    const rejected = await refreshMistralCatalog({
      apiKey: Redacted.make("sk-fixture"),
      fetch: async () => new Response("forbidden", { status: 403 }),
    });
    assert.isUndefined(rejected);

    const malformed = await refreshMistralCatalog({
      apiKey: Redacted.make("sk-fixture"),
      fetch: async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }),
    });
    assert.isUndefined(malformed);

    const offline = await refreshMistralCatalog({
      apiKey: Redacted.make("sk-fixture"),
      fetch: async () => {
        throw new Error("offline");
      },
    });
    assert.isUndefined(offline);
  });
});
