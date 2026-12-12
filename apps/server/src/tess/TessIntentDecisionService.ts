import {
  type TessIntentDecisionRequest,
  type TessIntentDecisionResponse,
  type TessRuntimeConfig,
  type TessTurnTrace,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as TessContextService from "./TessContextService.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

export class TessIntentDecisionError extends Schema.TaggedError<TessIntentDecisionError>()(
  "TessIntentDecisionError",
  {
    code: Schema.Literals(["disabled", "not_configured", "model_failed", "settings_failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface TessIntentModelInput {
  readonly prompt: string;
  readonly config: TessRuntimeConfig;
}
export interface TessIntentModelOutput {
  readonly text: string;
  readonly model: string;
}

/** Replace this small seam to run intent decisions on a local classifier instead of Tess's brain. */
export class TessIntentModel extends Context.Service<
  TessIntentModel,
  {
    readonly judge: (
      input: TessIntentModelInput,
    ) => Effect.Effect<TessIntentModelOutput, TessIntentDecisionError>;
  }
>()("t3/tess/TessIntentDecisionService/TessIntentModel") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decisionPrompt = (
  input: TessIntentDecisionRequest,
) => `You decide whether speech was meant for Tess, a personal assistant.
Return exactly one compact JSON object: {"decision":"act|ignore|ask","reason":"short reason","confidence":0.0}.

Rules:
- act: the words are an instruction or question directed to Tess.
- ignore: the words merely mention Tess or discuss her, but do not ask her to do anything.
- ask: direction is unclear enough that Tess should ask a short clarification.
- The wake word is evidence, not proof; content decides.

Examples:
Input: "Tess's wake word is bad" Wake word: false -> {"decision":"ignore","reason":"about Tess, not a request","confidence":0.95}
Input: "Tess, check the build" Wake word: true -> {"decision":"act","reason":"direct request to Tess","confidence":0.98}
Input: "the system I was talking about" Wake word: false -> {"decision":"ask","reason":"fragment without a clear addressee","confidence":0.62}

Recent transcript:
${input.transcript.slice(-6).join("\n") || "(none)"}

Kernel context:
${input.context?.trim() || "(none)"}

Wake word detected: ${input.wakeWordDetected ? "yes" : "no"}
Input: ${JSON.stringify(input.input)}`;

function parseDecision(raw: string): TessIntentDecisionResponse {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    return { decision: "ask", reason: "The decision model did not answer clearly.", confidence: 0 };
  }
  try {
    const parsed: unknown = JSON.parse(match[0]);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    const decision =
      value.decision === "act" || value.decision === "ignore" || value.decision === "ask"
        ? value.decision
        : "ask";
    return {
      decision,
      reason: typeof value.reason === "string" ? value.reason.slice(0, 240) : "Unclear intent.",
      confidence:
        typeof value.confidence === "number" && Number.isFinite(value.confidence)
          ? Math.max(0, Math.min(1, value.confidence))
          : decision === "ask"
            ? 0.25
            : 0.5,
    };
  } catch {
    return { decision: "ask", reason: "The decision model did not answer clearly.", confidence: 0 };
  }
}

const readConfig = Effect.fn("TessIntentDecisionService.readConfig")(function* (
  settingsService: ServerSettings.ServerSettingsService["Service"],
) {
  const settings = yield* settingsService.getSettings.pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- Settings and model failures can contain credentials or private input.
        new TessIntentDecisionError({
          code: "settings_failed",
          detail: "Could not read Tess runtime settings.",
        }),
    ),
  );
  return resolveTessEnvironmentSettings(settings).tessRuntime;
});

export const layerTessIntentModel = Layer.effect(
  TessIntentModel,
  Effect.gen(function* () {
    const modelClient = yield* TessModelClient.TessModelClient;
    const subscription = yield* TessSubscriptionAdapter.TessSubscriptionAdapter;
    const secretResolver = yield* SecretResolver.SecretResolver;
    const collect = <E>(stream: Stream.Stream<TessModelClient.TessModelStreamChunk, E>) =>
      Stream.runFold(
        stream,
        () => "",
        (text, chunk) => (chunk.type === "text_delta" ? text + chunk.text : text),
      );
    return TessIntentModel.of({
      judge: Effect.fn("TessIntentModel.judge")(function* ({ prompt, config }) {
        const model =
          config.fastModel.trim() || config.model.trim() || config.subscriptionModel.trim();
        if (config.providerMode === "subscription-cli") {
          const sessionId = `tess-intent-decision-${SecureRandom.uuidV4Unsafe()}`;
          const text = yield* collect(
            subscription.streamTurn({
              sessionId,
              providerInstanceId: config.subscriptionProviderInstanceId.trim(),
              model: config.subscriptionModel.trim() || model,
              systemPrompt:
                "You classify whether speech is meant for Tess. Answer only compact JSON.",
              tools: [],
              mcpServers: [],
              background: true,
              text: prompt,
            }),
          ).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- Settings and model failures can contain credentials or private input.
                new TessIntentDecisionError({
                  code: "model_failed",
                  detail: "The Tess intent model could not answer.",
                }),
            ),
            Effect.ensuring(subscription.closeSession(sessionId).pipe(Effect.ignore)),
          );
          return { text, model: config.subscriptionModel.trim() || model };
        }
        const apiKey = config.apiKey
          ? yield* requireSettingsSecret(secretResolver, config.apiKey).pipe(
              Effect.mapError(
                () =>
                  // oxlint-disable-next-line t3code/require-error-cause -- Settings and model failures can contain credentials or private input.
                  new TessIntentDecisionError({
                    code: "settings_failed",
                    detail: "Could not resolve Tess runtime API key.",
                  }),
              ),
            )
          : "";
        const text = yield* collect(
          modelClient.streamChat({
            providerMode: config.providerMode,
            baseUrl: config.baseUrl,
            apiKey,
            model,
            systemPrompt:
              "You classify whether speech is meant for Tess. Answer only compact JSON.",
            messages: [{ role: "user", content: prompt }],
            tools: [],
            maxTokens: 160,
          }),
        ).pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- Settings and model failures can contain credentials or private input.
              new TessIntentDecisionError({
                code: "model_failed",
                detail: "The Tess intent model could not answer.",
              }),
          ),
        );
        return { text, model };
      }),
    });
  }),
);

export class TessIntentDecisionService extends Context.Service<
  TessIntentDecisionService,
  {
    readonly decide: (
      input: TessIntentDecisionRequest,
    ) => Effect.Effect<TessIntentDecisionResponse, TessIntentDecisionError>;
  }
>()("t3/tess/TessIntentDecisionService") {}

export const layer = Layer.effect(
  TessIntentDecisionService,
  Effect.gen(function* () {
    const judge = yield* TessIntentModel;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const contextService = yield* TessContextService.TessContextService;
    const traceRecorder = yield* TessTraceRecorder.TessTraceRecorder;
    const clock = yield* Clock.Clock;

    const decide: TessIntentDecisionService["Service"]["decide"] = Effect.fn(
      "TessIntentDecisionService.decide",
    )(function* (input) {
      const config = yield* readConfig(settingsService);
      if (!config.enabled) {
        return yield* new TessIntentDecisionError({
          code: "disabled",
          detail: "Tess fast runtime is disabled in server settings.",
        });
      }
      const startedMs = yield* Clock.currentTimeMillis;
      const providerInstanceId =
        config.providerMode === "subscription-cli"
          ? config.subscriptionProviderInstanceId.trim()
          : config.providerMode;
      const assembled =
        input.context !== undefined
          ? input.context
          : yield* contextService
              .assemble({
                input: input.input,
                messages: input.transcript.map((text) => ({
                  role: "user" as const,
                  content: text,
                })),
                providerInstanceId,
                model:
                  config.fastModel.trim() || config.model.trim() || config.subscriptionModel.trim(),
                mode: "voice",
              })
              .pipe(
                Effect.map((context) => context.text),
                Effect.orElseSucceed(() => ""),
              );
      const output = yield* judge.judge({
        prompt: decisionPrompt({ ...input, context: assembled }),
        config,
      });
      const decision = parseDecision(output.text);
      const totalMs = Math.max(0, clock.currentTimeMillisUnsafe() - startedMs);
      const trace: TessTurnTrace = {
        messages: [
          { role: "user", content: input.input },
          { role: "assistant", content: encodeUnknownJson(decision) },
        ],
        tools: [],
        confirmations: [],
        meta: {
          thread_id: "tess-runtime:intent-decision",
          title: "Tess intent decision",
          run_id: `intent_${startedMs.toString(36)}`,
          provider_instance: `tess-runtime:intent:${config.providerMode}`,
          label: null,
          model: output.model,
          outcome: "completed",
          started_at: DateTime.formatIso(DateTime.makeUnsafe(startedMs)),
          first_token_ms: null,
          first_sentence_ms: null,
          total_ms: totalMs,
        },
      };
      yield* traceRecorder.record(trace).pipe(Effect.ignore);
      return decision;
    });

    return TessIntentDecisionService.of({ decide });
  }),
);
