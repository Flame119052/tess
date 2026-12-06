import { it } from "@effect/vitest";
import { DEFAULT_SCENE_THRESHOLDS } from "@t3tools/tess-kernel";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import { scoreVoiceCalls } from "./CallEval.ts";

it.effect("posts the selected scene and bearer and only accepts a 26-take score", () =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let takes = 26;
    const score = (url: string) =>
      scoreVoiceCalls({
        url,
        token: Redacted.make("fixture-grader-token"),
        client,
        thresholds: DEFAULT_SCENE_THRESHOLDS,
        scene: "on_call",
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
          expect(String(url)).toBe("http://127.0.0.1:3790/");
          expect(new Headers(init?.headers).get("authorization")).toBe(
            "Bearer fixture-grader-token",
          );
          expect(init?.redirect).toBe("error");
          expect(JSON.parse(String(init?.body))).toEqual({
            nameFusionThreshold: DEFAULT_SCENE_THRESHOLDS.name_fusion_threshold.on_call,
            scene: "on_call",
          });
          return Response.json({ takes, caught: 18, falseCalls: 2 });
        }),
      );
    expect(yield* score("http://127.0.0.1:3790/")).toEqual({
      takes: 26,
      caught: 18,
      falseCalls: 2,
    });
    takes = 25;
    expect(yield* score("http://127.0.0.1:3790/")).toBeNull();
    expect(yield* score("http://example.invalid/")).toBeNull();
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
