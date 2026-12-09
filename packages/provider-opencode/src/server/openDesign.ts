import { OPENDESIGN_DRIVER_KIND } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { OpenDesignModelId } from "../settings.ts";

const BASE_URL = "https://amr-link.open-design.ai/v1";
const KEY_ENV = "OPENDESIGN_API_KEY";
const PROVIDER_ID = OPENDESIGN_DRIVER_KIND;
const modelCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const isModelId = Schema.is(OpenDesignModelId);

export const readOpenDesignModels = Effect.fn("OpenDesign.readModels")(
  function* (key: string, fallback: string) {
    const http = yield* HttpClient.HttpClient;
    const catalog = yield* http
      .execute(HttpClientRequest.get(`${BASE_URL}/models`).pipe(HttpClientRequest.bearerToken(key)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(modelCatalog)),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ({ data: [] })),
      );
    return [...new Set([...catalog.data.map(({ id }) => id.trim()), fallback])].filter(
      (id) => isModelId(id) && !id.includes(key),
    );
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.withTracerEnabled(false),
);

export function openDesignEnvironment(input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly generation: "v1" | "v2";
  readonly key: string;
  readonly modelIds: ReadonlyArray<string>;
  readonly profile: { readonly config: string; readonly data: string; readonly state: string };
}): NodeJS.ProcessEnv {
  const { environment, generation, key, modelIds, profile } = input;
  const provider = {
    name: "OpenDesign",
    env: [KEY_ENV],
    models: Object.fromEntries(modelIds.map((id) => [id, { name: id }])),
  };
  const model = modelIds[0] === undefined ? {} : { model: `${PROVIDER_ID}/${modelIds[0]}` };
  const settings = { baseURL: BASE_URL };
  const config =
    generation === "v2"
      ? {
          ...model,
          providers: {
            [PROVIDER_ID]: {
              ...provider,
              package: "@opencode/ai/providers/openai-compatible",
              settings,
            },
          },
        }
      : {
          ...model,
          enabled_providers: [PROVIDER_ID],
          provider: {
            [PROVIDER_ID]: { ...provider, npm: "@ai-sdk/openai-compatible", options: settings },
          },
        };
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(([name]) => {
        const upper = name.toUpperCase();
        return (
          !upper.startsWith("OPENCODE_") &&
          upper !== KEY_ENV &&
          upper !== "XDG_CONFIG_HOME" &&
          upper !== "XDG_DATA_HOME" &&
          upper !== "XDG_STATE_HOME"
        );
      }),
    ),
    XDG_CONFIG_HOME: profile.config,
    XDG_DATA_HOME: profile.data,
    XDG_STATE_HOME: profile.state,
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    [KEY_ENV]: key,
  };
}
