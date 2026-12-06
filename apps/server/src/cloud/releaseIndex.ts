import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const FALLBACK_RELEASE_INDEX_TIMEOUT = Duration.seconds(15);
const FALLBACK_RELEASE_INDEX_MAX_PAGES = 3;

export const resolveLatestPublishedChannelRelease = Effect.fn(
  "cloud.server_self_update.resolve_latest_published_channel_release",
)(function* (
  httpClient: HttpClient.HttpClient,
  channel: CliReleaseChannel,
  maximumVersion?: string,
) {
  const environment = yield* Effect.serviceOption(HostProcess.Environment);
  const githubToken = Option.isSome(environment)
    ? environment.value.GH_TOKEN?.trim() || environment.value.GITHUB_TOKEN?.trim() || undefined
    : undefined;
  for (let page = 1; page <= FALLBACK_RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const releases = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.flatMap((body) => decodeReleaseIndex(body)),
      Effect.timeout(FALLBACK_RELEASE_INDEX_TIMEOUT),
      Effect.option,
    );
    if (Option.isNone(releases)) return undefined;
    const version = newestCliReleaseVersion(releases.value, channel, { maximumVersion });
    if (version !== undefined) return version;
    if (releases.value.length === 0) break;
  }
  return undefined;
});
