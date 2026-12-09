import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect } from "vite-plus/test";

import { openDesignEnvironment, readOpenDesignModels } from "./openDesign.ts";

const fixtureKey = "open-design-test-credential";
const modelIds = ["vendor/fixture-chat", "fixture-backup"];

describe("OpenDesign model catalog", () => {
  it.effect("loads the gateway catalog with bearer auth and keeps the manual model", () => {
    const http = HttpClient.make((request) => {
      assert.strictEqual(request.url, "https://amr-link.open-design.ai/v1/models");
      assert.strictEqual(request.headers.authorization, `Bearer ${fixtureKey}`);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            data: [
              { id: modelIds[0] },
              { id: modelIds[0] },
              { id: fixtureKey },
              { id: "invalid model" },
            ],
          }),
        ),
      );
    });
    return readOpenDesignModels(fixtureKey, modelIds[1]!).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.map((models) => assert.deepEqual(models, modelIds)),
    );
  });

  it.effect("uses the manual model when the catalog cannot be read", () => {
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ error: { message: fixtureKey } }, { status: 404 }),
        ),
      ),
    );
    return readOpenDesignModels(fixtureKey, modelIds[0]!).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.map((models) => assert.deepEqual(models, [modelIds[0]])),
    );
  });
});

describe("OpenDesign OpenCode configuration", () => {
  const environment = {
    PATH: "/usr/bin",
    OPENCODE_CONFIG_CONTENT: '{"model":"unrelated"}',
    OPENCODE_CONFIG_DIR: "/unrelated",
    XDG_DATA_HOME: "/unrelated-data",
    opendesign_api_key: "ambient-key",
  };
  const profile = { config: "/instance/config", data: "/instance/data", state: "/instance/state" };
  const common = {
    name: "OpenDesign",
    env: ["OPENDESIGN_API_KEY"],
    models: {
      "vendor/fixture-chat": { name: "vendor/fixture-chat" },
      "fixture-backup": { name: "fixture-backup" },
    },
  };
  const settings = { baseURL: "https://amr-link.open-design.ai/v1" };

  it.each([
    [
      "v1",
      {
        enabled_providers: ["opendesign"],
        provider: {
          opendesign: { ...common, npm: "@ai-sdk/openai-compatible", options: settings },
        },
      },
    ],
    [
      "v2",
      {
        providers: {
          opendesign: { ...common, package: "@opencode/ai/providers/openai-compatible", settings },
        },
      },
    ],
  ] as const)(
    "injects the %s gateway config and keeps the key in the child environment",
    (generation, config) => {
      const child = openDesignEnvironment({
        environment,
        generation,
        key: fixtureKey,
        modelIds,
        profile,
      });
      expect(child.OPENDESIGN_API_KEY).toBe(fixtureKey);
      expect(child.OPENCODE_CONFIG_CONTENT).not.toContain(fixtureKey);
      expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT!)).toEqual({
        model: "opendesign/vendor/fixture-chat",
        ...config,
      });
      expect(child).toMatchObject({
        PATH: environment.PATH,
        XDG_CONFIG_HOME: profile.config,
        XDG_DATA_HOME: profile.data,
        XDG_STATE_HOME: profile.state,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      });
      expect(child.OPENCODE_CONFIG_DIR).toBeUndefined();
      expect(child.opendesign_api_key).toBeUndefined();
      expect(environment.XDG_DATA_HOME).toBe("/unrelated-data");
    },
  );
});
