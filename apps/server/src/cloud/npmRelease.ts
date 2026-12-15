import {
  ServerNpmReleaseError,
  type ServerNpmRelease,
  ServerNpmReleaseInput,
} from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV, cliReleaseAssetUrl } from "@t3tools/shared/cliRelease";
import { tessConfig } from "@t3tools/shared/tessEnvironment";
import * as Cache from "effect/Cache";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

import { resolveLatestPublishedChannelRelease } from "./releaseIndex.ts";

const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

const decodeMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      databaseMigration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
);

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const releaseBaseUrl = Option.getOrUndefined(
    yield* tessConfig(CLI_RELEASE_BASE_URL_ENV, Config.String).pipe(Config.option),
  );
  const unavailable = new ServerNpmReleaseError({
    reason: "Could not read Tess release metadata.",
  });
  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(
      function* (spec: string) {
        const version =
          spec === "latest" || spec === "nightly"
            ? yield* resolveLatestPublishedChannelRelease(http, spec === "latest" ? "stable" : spec)
            : spec;
        if (version === undefined) return null;
        const response = yield* http.get(
          cliReleaseAssetUrl(version, "cli-metadata.json", releaseBaseUrl),
        );
        if (response.status === 404) return null;
        if (response.status < 200 || response.status >= 300) return yield* unavailable;
        const metadata = yield* decodeMetadata(yield* response.text);
        if (metadata.version !== version) return yield* unavailable;
        return metadata;
      },
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unavailable),
    ),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input: ServerNpmReleaseInput) {
      const { spec } = yield* decodeInput(input).pipe(Effect.mapError(() => unavailable));
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
