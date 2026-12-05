import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const version = "0.1.5-nightly.20261030.1";

it.effect("uses the Tess release index and caches database compatibility metadata", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const http = HttpClient.make((request) => {
      calls.push(request.url);
      const json = request.url.startsWith("https://api.github.com/")
        ? [{ tag_name: "v0.1.5" }, { tag_name: `v${version}` }]
        : { version, databaseMigration: 42 };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json)));
    });
    const service = yield* NpmRelease.make().pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(yield* service.get({ spec: "nightly" })).toEqual({ version, databaseMigration: 42 });
    }
    expect(calls).toEqual([
      "https://api.github.com/repos/Flame119052/tess/releases?per_page=100&page=1",
      `https://github.com/Flame119052/tess/releases/download/v${version}/cli-metadata.json`,
    ]);
    yield* TestClock.adjust("1 minute");
    yield* service.get({ spec: "nightly" });
    expect(calls).toHaveLength(4);
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
);

it.effect("leaves compatibility unknown for old releases without metadata", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
    );
    const service = yield* NpmRelease.make().pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    expect(yield* service.get({ spec: version })).toBeNull();
  }),
);

it.effect("rejects metadata stamped with a different version", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version: "0.1.4", databaseMigration: 42 }),
        ),
      ),
    );
    const service = yield* NpmRelease.make().pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const failure = yield* Effect.flip(service.get({ spec: version }));
    expect(failure.reason).toBe("Could not read Tess release metadata.");
  }),
);
