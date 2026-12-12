import {
  type TessEntityProactiveState,
  type TessProactiveEvaluateRequest,
  type TessProactiveEvaluateResponse,
  type TessProactiveEvent,
  type TessProactiveSuggestion,
  type TessProactiveSuggestionsResponse,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import { TessLiveAwarenessService } from "./TessLiveAwarenessService.ts";

export class TessProactiveError extends Schema.TaggedError<TessProactiveError>()(
  "TessProactiveError",
  {
    code: Schema.Literals(["settings_failed", "suggestion_not_found"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface ProactiveState {
  readonly suggestions: ReadonlyArray<TessProactiveSuggestion>;
  readonly lastCreatedMs: number | null;
  readonly nextId: number;
}

const initialState: ProactiveState = { suggestions: [], lastCreatedMs: null, nextId: 0 };

function candidateFor(input: string) {
  const normalized = input.toLowerCase();
  if (/(?:build|tests?|ci)\s+(?:is|are|keeps?|still)?\s*(?:failing|broken|red)/.test(normalized)) {
    return "I noticed the build may be failing. Want me to check what broke?";
  }
  if (/\b(?:deployment|deploy)\s+(?:failed|is stuck)\b/.test(normalized)) {
    return "I noticed the deployment may need attention. Want me to look into it?";
  }
  if (/\b(?:i need to|we need to)\s+remember\b/.test(normalized)) {
    return "I noticed that sounded worth remembering. Want me to save it?";
  }
  return null;
}

export class TessProactiveService extends Context.Service<
  TessProactiveService,
  {
    readonly list: (input?: {
      readonly includeDismissed?: boolean;
    }) => Effect.Effect<TessProactiveSuggestionsResponse, TessProactiveError>;
    readonly evaluate: (
      input: TessProactiveEvaluateRequest,
    ) => Effect.Effect<TessProactiveEvaluateResponse, TessProactiveError>;
    readonly dismiss: (
      suggestionId: string,
    ) => Effect.Effect<TessProactiveSuggestion, TessProactiveError>;
    readonly restore: (
      suggestionId: string,
    ) => Effect.Effect<TessProactiveSuggestion, TessProactiveError>;
    readonly exportState: Effect.Effect<TessEntityProactiveState>;
    readonly importState: (state: TessEntityProactiveState) => Effect.Effect<void>;
    readonly events: Stream.Stream<TessProactiveEvent>;
  }
>()("t3/tess/TessProactiveService") {}

export const layer = Layer.effect(
  TessProactiveService,
  Effect.gen(function* () {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const liveAwareness = yield* TessLiveAwarenessService;
    const stateRef = yield* Ref.make(initialState);
    const pubsub = yield* PubSub.unbounded<TessProactiveEvent>();

    const config = settingsService.getSettings.pipe(
      Effect.map((settings) => resolveTessEnvironmentSettings(settings).tessRuntime),
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- Settings parse errors can include credentials.
          new TessProactiveError({
            code: "settings_failed",
            detail: "Could not read Tess proactive settings.",
          }),
      ),
    );
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

    const list: TessProactiveService["Service"]["list"] = Effect.fn("TessProactiveService.list")(
      function* (input) {
        const runtime = yield* config;
        const state = yield* Ref.get(stateRef);
        const rateLimitedUntil =
          state.lastCreatedMs === null
            ? null
            : iso(state.lastCreatedMs + runtime.proactiveRateLimitMs);
        return {
          enabled: runtime.proactiveEnabled,
          suggestions: input?.includeDismissed
            ? state.suggestions
            : state.suggestions.filter((suggestion) => suggestion.dismissedAt === null),
          rateLimitedUntil,
        };
      },
    );

    const exportState: TessProactiveService["Service"]["exportState"] = Ref.get(stateRef);

    const importState: TessProactiveService["Service"]["importState"] = Effect.fn(
      "TessProactiveService.importState",
    )((next) =>
      Ref.set(stateRef, {
        suggestions: [...next.suggestions],
        lastCreatedMs: next.lastCreatedMs,
        nextId: next.nextId,
      }),
    );

    const evaluate: TessProactiveService["Service"]["evaluate"] = Effect.fn(
      "TessProactiveService.evaluate",
    )(function* (input) {
      const runtime = yield* config;
      if (!runtime.proactiveEnabled) {
        return { enabled: false, rateLimited: false, suggestion: null };
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      if (
        state.lastCreatedMs !== null &&
        nowMs - state.lastCreatedMs < runtime.proactiveRateLimitMs
      ) {
        return { enabled: true, rateLimited: true, suggestion: null };
      }
      const liveSummary = yield* liveAwareness
        .contextSummary({ limit: 3 })
        .pipe(Effect.orElseSucceed(() => ""));
      const observation = [input.input, input.liveActivity, liveSummary]
        .filter((part): part is string => part !== undefined && part.trim().length > 0)
        .join(" ");
      const text = candidateFor(observation);
      if (
        text === null ||
        state.suggestions.some((s) => s.dismissedAt === null && s.text === text)
      ) {
        return { enabled: true, rateLimited: false, suggestion: null };
      }
      const suggestion: TessProactiveSuggestion = {
        id: `tess_suggestion_${nowMs.toString(36)}_${state.nextId}`,
        text,
        createdAt: iso(nowMs),
        source: input.sessionId ?? "manual",
        dismissedAt: null,
      };
      yield* Ref.update(stateRef, (current) => ({
        suggestions: [...current.suggestions, suggestion].slice(-50),
        lastCreatedMs: nowMs,
        nextId: current.nextId + 1,
      }));
      yield* PubSub.publish(pubsub, {
        type: "suggestion_created",
        suggestion,
      } satisfies TessProactiveEvent);
      return { enabled: true, rateLimited: false, suggestion };
    });

    const update = Effect.fn("TessProactiveService.update")(function* (
      suggestionId: string,
      dismissed: boolean,
    ) {
      const nowIso = iso(yield* Clock.currentTimeMillis);
      const existing = (yield* Ref.get(stateRef)).suggestions.find(
        (suggestion) => suggestion.id === suggestionId,
      );
      if (existing === undefined) {
        return yield* new TessProactiveError({
          code: "suggestion_not_found",
          detail: "Tess does not have that suggestion.",
        });
      }
      const updated: TessProactiveSuggestion = {
        ...existing,
        dismissedAt: dismissed ? nowIso : null,
      };
      yield* Ref.update(stateRef, (current) => ({
        ...current,
        suggestions: current.suggestions.map((suggestion) =>
          suggestion.id === suggestionId ? updated : suggestion,
        ),
      }));
      yield* PubSub.publish(pubsub, {
        type: dismissed ? "suggestion_dismissed" : "suggestion_restored",
        suggestion: updated,
      } satisfies TessProactiveEvent);
      return updated;
    });

    return TessProactiveService.of({
      list,
      exportState,
      importState,
      evaluate,
      dismiss: Effect.fn("TessProactiveService.dismiss")((suggestionId: string) =>
        update(suggestionId, true),
      ),
      restore: Effect.fn("TessProactiveService.restore")((suggestionId: string) =>
        update(suggestionId, false),
      ),
      events: Stream.fromPubSub(pubsub),
    });
  }),
);
