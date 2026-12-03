// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalConsoleInEffect:off globalJsonInEffect:off schemaSyncInEffect:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off - Standalone opt-in smoke runner prints machine-readable timings and owns temporary directories.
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

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const model = process.env.TESS_SMOKE_MODEL?.trim() || TESS_DEFAULT_SUBSCRIPTION_MODEL;
const prompt =
  process.env.TESS_SMOKE_PROMPT?.trim() ||
  "Say one short friendly sentence, then stop. Do not use any tools.";

const main = Effect.gen(function* () {
  const cwd = yield* Effect.tryPromise({
    try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-claude-smoke-")),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  const cleanup = Effect.tryPromise({
    try: () => NodeFSP.rm(cwd, { recursive: true, force: true }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

  yield* Effect.acquireUseRelease(
    Effect.succeed(cwd),
    (workdir) =>
      Effect.gen(function* () {
        const settings = decodeClaudeSettings({});
        const capability = yield* makeClaudeTessCapability({
          settings,
          environment: process.env,
          cwd: workdir,
        });

        const openStarted = NodePerfHooks.performance.now();
        const session = yield* capability.openSession({
          sessionId: "claude-smoke",
          providerInstanceId: "claude-smoke",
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
        console.log(
          JSON.stringify(
            {
              model,
              sessionOpenMs: Math.round(sessionOpenMs),
              firstTokenMs: firstTokenMs === null ? null : Math.round(firstTokenMs),
              firstSentenceMs: firstSentenceMs === null ? null : Math.round(firstSentenceMs),
              totalMs: Math.round(totalMs),
              finishReason,
              text,
            },
            null,
            2,
          ),
        );
      }),
    () => cleanup,
  );
});

Effect.runPromise(main).catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});
