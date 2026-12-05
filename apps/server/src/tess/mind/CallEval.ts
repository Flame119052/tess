import { callEvalCandidate, type CallEvalScore, type SceneThresholds } from "@t3tools/tess-kernel";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest } from "effect/http";

/**
 * Where the voice lab serves its grader for the sealed Tess-call set. The set is read to score a
 * calibration and for nothing else: the app never trains on it, tunes on it, or edits the grader.
 */
const CALL_EVAL_URL_ENV = "T3_TESS_VOICE_EVAL_URL";

/** A change the brain may not be scored on is kept; how long the grader may take to say so. */
const CALL_EVAL_DEADLINE_MS = 20_000;

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i;

export const callEvalUrl = (env: Readonly<Record<string, string | undefined>> = process.env) => {
  const url = (env[CALL_EVAL_URL_ENV] ?? "").trim();
  return LOOPBACK.test(url) ? url : null;
};

const scoreOf = (body: unknown): CallEvalScore | null => {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  const takes = Number(record["takes"]);
  const caught = Number(record["caught"]);
  const falseCalls = Number(record["falseCalls"]);
  if (![takes, caught, falseCalls].every(Number.isFinite)) return null;
  if (takes <= 0 || caught < 0 || caught > takes || falseCalls < 0) return null;
  return { takes, caught, falseCalls };
};

/**
 * Grades one candidate threshold set against the held-out calls. Returns null whenever the grader
 * is absent, slow or malformed, which the caller reads as "keep, unscored" rather than as damage.
 */
export const scoreVoiceCalls = Effect.fn("TessMind.callEval")(function* (input: {
  readonly url: string;
  readonly client: HttpClient.HttpClient;
  readonly thresholds: SceneThresholds;
  readonly deadlineMs?: number;
}) {
  const request = HttpClientRequest.post(input.url).pipe(
    HttpClientRequest.setHeader("accept", "application/json"),
    HttpClientRequest.bodyJsonUnsafe(callEvalCandidate(input.thresholds)),
  );
  const response = yield* input.client.execute(request).pipe(
    Effect.timeoutOption(`${input.deadlineMs ?? CALL_EVAL_DEADLINE_MS} millis`),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(response)) return null;
  if (response.value.status !== 200) return null;
  const body = yield* response.value.json.pipe(Effect.orElseSucceed(() => undefined));
  return scoreOf(body);
});
