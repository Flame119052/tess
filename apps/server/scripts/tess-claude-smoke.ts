// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-console-in-effect, effecttsgo/global-json-in-effect, effecttsgo/global-error-in-effect-catch, effecttsgo/global-error-in-effect-failure -- Standalone opt-in smoke runner prints machine-readable timings and owns temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

import { ClaudeSettings, TESS_DEFAULT_SUBSCRIPTION_MODEL } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeClaudeTessCapability } from "../src/provider/Drivers/ClaudeTess.ts";
import { buildTessSystemPrompt } from "../src/tess/TessConstitution.ts";

type SmokeProfile = "lean" | "default";

interface SmokeSample {
  readonly profile: SmokeProfile;
  readonly iteration: number;
  readonly runOrder: number;
  readonly sessionOpenMs: number;
  readonly firstTokenMs: number | null;
  readonly firstSentenceMs: number | null;
  readonly totalMs: number;
  readonly finishReason: string | null;
  readonly text: string;
}

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const model = process.env.TESS_SMOKE_MODEL?.trim() || TESS_DEFAULT_SUBSCRIPTION_MODEL;
const prompt =
  process.env.TESS_SMOKE_PROMPT?.trim() ||
  "Say one short friendly sentence, then stop. Do not use any tools.";

const argumentValue = (name: string): string | undefined => {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
};

const profileArgument = argumentValue("profile") ?? process.env.TESS_SMOKE_PROFILE ?? "compare";
if (profileArgument !== "lean" && profileArgument !== "default" && profileArgument !== "compare") {
  throw new Error(`Unsupported smoke profile '${profileArgument}'. Use lean, default, or compare.`);
}
const iterations = Number(argumentValue("iterations") ?? process.env.TESS_SMOKE_ITERATIONS ?? "1");
if (!Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("Smoke iterations must be a positive integer.");
}

const runs: ReadonlyArray<readonly [profile: SmokeProfile, iteration: number]> =
  profileArgument === "compare"
    ? Array.from({ length: iterations * 2 }, (_, index) => {
        const iteration = Math.floor(index / 2) + 1;
        const firstForIteration: SmokeProfile = iteration % 2 === 0 ? "lean" : "default";
        const profile =
          index % 2 === 0 ? firstForIteration : firstForIteration === "lean" ? "default" : "lean";
        return [profile, iteration] as const;
      })
    : Array.from({ length: iterations }, (_, index) => [profileArgument, index + 1] as const);

const round = (value: number): number => Math.round(value);
const mean = (values: ReadonlyArray<number | null>): number | null => {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return null;
  return round(present.reduce((sum, value) => sum + value, 0) / present.length);
};

const summarize = (samples: ReadonlyArray<SmokeSample>) => ({
  samples,
  mean: {
    sessionOpenMs: mean(samples.map((sample) => sample.sessionOpenMs)),
    firstTokenMs: mean(samples.map((sample) => sample.firstTokenMs)),
    firstSentenceMs: mean(samples.map((sample) => sample.firstSentenceMs)),
    totalMs: mean(samples.map((sample) => sample.totalMs)),
  },
});

const delta = (lean: number | null, baseline: number | null): number | null =>
  lean === null || baseline === null ? null : round(lean - baseline);

const runSample = Effect.fn("TessClaudeSmoke.runSample")(function* (
  profile: SmokeProfile,
  iteration: number,
  runOrder: number,
) {
  const cwd = yield* Effect.tryPromise({
    try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), `tess-claude-${profile}-`)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  const cleanup = Effect.tryPromise({
    try: () => NodeFSP.rm(cwd, { recursive: true, force: true }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

  return yield* Effect.acquireUseRelease(
    Effect.succeed(cwd),
    (workdir) =>
      Effect.gen(function* () {
        const settings = decodeClaudeSettings({});
        const capability = yield* makeClaudeTessCapability({
          settings,
          environment: process.env,
          cwd: workdir,
          configuration: profile,
        });

        const openStarted = NodePerfHooks.performance.now();
        const session = yield* capability.openSession({
          sessionId: `claude-smoke-${profile}-${iteration}`,
          providerInstanceId: `claude-smoke-${profile}`,
          model,
          systemPrompt: buildTessSystemPrompt({ toolNames: [] }),
          tools: [],
        });
        const sessionOpenMs = NodePerfHooks.performance.now() - openStarted;

        const turnStarted = NodePerfHooks.performance.now();
        let firstTokenMs: number | null = null;
        let firstSentenceMs: number | null = null;
        let finishReason: string | null = null;
        let text = "";

        yield* session.stream({ text: prompt }).pipe(
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              if (chunk.type === "text_delta") {
                if (firstTokenMs === null)
                  firstTokenMs = NodePerfHooks.performance.now() - turnStarted;
                text += chunk.text;
                if (firstSentenceMs === null && /[.!?](?:\s|$)/.test(text)) {
                  firstSentenceMs = NodePerfHooks.performance.now() - turnStarted;
                }
              } else if (chunk.type === "finish") {
                finishReason = chunk.finishReason;
              }
            }),
          ),
          Effect.ensuring(session.close.pipe(Effect.ignore)),
        );

        const totalMs = NodePerfHooks.performance.now() - turnStarted;
        return {
          profile,
          iteration,
          runOrder,
          sessionOpenMs: round(sessionOpenMs),
          firstTokenMs: firstTokenMs === null ? null : round(firstTokenMs),
          firstSentenceMs: firstSentenceMs === null ? null : round(firstSentenceMs),
          totalMs: round(totalMs),
          finishReason,
          text,
        } satisfies SmokeSample;
      }),
    () => cleanup,
  );
});

const main = Effect.gen(function* () {
  const samples = yield* Effect.forEach(
    runs,
    ([profile, iteration], index) => runSample(profile, iteration, index + 1),
    { concurrency: 1 },
  );

  const leanSamples = samples.filter((sample) => sample.profile === "lean");
  const defaultSamples = samples.filter((sample) => sample.profile === "default");
  const lean = summarize(leanSamples);
  const baseline = summarize(defaultSamples);
  console.log(
    JSON.stringify(
      {
        model,
        iterations,
        profiles: {
          lean,
          default: baseline,
        },
        comparison:
          leanSamples.length > 0 && defaultSamples.length > 0
            ? {
                positiveMeansLeanIsSlowerThanDefault: true,
                sessionOpenMsDelta: delta(lean.mean.sessionOpenMs, baseline.mean.sessionOpenMs),
                firstTokenMsDelta: delta(lean.mean.firstTokenMs, baseline.mean.firstTokenMs),
                firstSentenceMsDelta: delta(
                  lean.mean.firstSentenceMs,
                  baseline.mean.firstSentenceMs,
                ),
                totalMsDelta: delta(lean.mean.totalMs, baseline.mean.totalMs),
              }
            : null,
      },
      null,
      2,
    ),
  );
});

Effect.runPromise(main).catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});
