import {
  callEvalCandidate,
  type CallEvalScore,
  type SceneState,
  type SceneThresholds,
} from "@t3tools/tess-kernel";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { loopbackVoiceUrl } from "../../speech/TessVoiceSidecar.ts";

const CallEvalScoreSchema = Schema.Struct({
  takes: Schema.Literal(26),
  caught: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 26 })),
  falseCalls: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 26 })),
}).check(Schema.makeFilter((score) => score.caught + score.falseCalls <= score.takes));
const decodeScore = Schema.decodeUnknownOption(CallEvalScoreSchema);

export const configuredCallEval = Config.all({
  url: Config.option(Config.String("T3_TESS_VOICE_EVAL_URL")),
  token: Config.option(Config.Redacted("T3_TESS_VOICE_EVAL_TOKEN")),
}).pipe(
  Effect.map(({ url, token }) => {
    const endpoint = loopbackVoiceUrl(Option.getOrUndefined(url));
    return endpoint ? { url: endpoint, token: Option.getOrUndefined(token) } : null;
  }),
  Effect.orElseSucceed(() => null),
);

export const scoreVoiceCalls = Effect.fn("TessMind.callEval")(function* (input: {
  readonly url: string;
  readonly token: Redacted.Redacted<string> | undefined;
  readonly client: HttpClient.HttpClient;
  readonly thresholds: SceneThresholds;
  readonly scene: SceneState;
}): Effect.fn.Return<CallEvalScore | null> {
  const url = loopbackVoiceUrl(input.url);
  if (!url) return null;
  const request = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeader("accept", "application/json"),
    HttpClientRequest.bodyJsonUnsafe(callEvalCandidate(input.thresholds, input.scene)),
  );
  return yield* input.client
    .execute(input.token ? HttpClientRequest.bearerToken(request, input.token) : request)
    .pipe(
      Effect.flatMap((response) =>
        response.status === 200
          ? Effect.map(response.json, (body) => Option.getOrNull(decodeScore(body)))
          : Effect.succeed(null),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("20 seconds"),
      Effect.orElseSucceed(() => null),
    );
});
