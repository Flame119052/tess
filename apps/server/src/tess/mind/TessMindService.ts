// oxlint-disable effecttsgo/node-builtin-import -- only a synchronous existence probe of the local embedder directory at layer build.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEFAULT_TESS_SESSION_ID,
  type TessMindPrewarmRequest,
  DEFAULT_TESS_VOICE_RAM_CAP_MB,
  DEFAULT_TESS_VOICE_STORAGE_CAP_MB,
  TessMindErrorCode,
  TESS_MIND_JUDGE_MODEL,
  TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
  voiceStorageBudget,
  type TessMindContextPreview,
  type TessMindDreamResult,
  type TessMindEvent,
  type TessMindMoodReading,
  type TessMindPersona,
  type TessMindRoleConfig,
  type TessMindRoles,
  type TessMindSettings,
  type TessSceneDecisionRecordResponse,
  type TessSceneReaction,
  type TessSceneState,
  type TessSceneThresholds,
  type TessSceneToleranceResponse,
  type TessSpeakDecision,
  type TessMindLocalModelsResponse,
  type TessMindWeeklyPage,
  type TessVoiceStorageBudget,
} from "@t3tools/contracts";
import {
  classifyTurn,
  contentWords,
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  sanitizeRetrievalSettings,
  policyNeighbors,
  policySettingsJson,
  policyVerdict,
  scorePolicyProbe,
  summarizePolicy,
  type PolicyProbe,
  type PolicyScore,
  type PolicySettings,
  type RetrievalCache,
  DREAM_V2_SYSTEM_PROMPT,
  dreamV2Prompt,
  parseDreamV2,
  planContext,
  memoryCandidates,
  preferenceCandidates,
  snippet,
  assistantMemoryChunks,
  splitAssistantMemory,
  extractPreferences,
  extractSemanticPreferences,
  semanticPreferenceCandidates,
  containsSecretLike,
  redact,
  SEMANTIC_PREFERENCE_PROTOTYPES,
  annotateRelativeDates,
  PREFERENCE_FACETS,
  PREFERENCE_SCOPES,
  PREFERENCE_SCOPE_NAMES,
  scopesFor,
  TRAIT_FACETS,
  sanitizeContextPolicy,
  sanitizeSelectionSettings,
  DEFAULT_SELECTION_SETTINGS,
  deadlineFor,
  resolveQuery,
  expandQueryLexicon,
  selectMemories,
  selectionForMode,
  compareCallEval,
  SCENE_STATES,
  selectionForSlot,
  SpeculativeRetrieval,
  type ContextCandidate,
  type ResolvedQuery,
  type SelectionSettings,
  type SelectedMemory,
  type ContextPlan,
  type ContextPolicyKnobs,
  type MemorySubject,
  type MindErasure,
  type MindErasureResult,
  type MindStores,
  type MoodReading,
  type GraphFact,
  type RetrievedMemory,
  type RetrievalSettings,
  type SceneThresholds,
  type SceneState,
} from "@t3tools/tess-kernel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { ServerConfig } from "../../config.ts";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../../serverSettings.ts";
import { TessKernelService } from "../TessKernelService.ts";
import { TessLiveAwarenessService } from "../TessLiveAwarenessService.ts";
import { TESS_OWNER_MEMORY_SCOPE } from "../TessMemoryService.ts";
import { TessVoiceSidecar } from "../../speech/TessVoiceSidecar.ts";
import { configuredCallEval, scoreVoiceCalls } from "./CallEval.ts";
import { TessEmbedder } from "./TessEmbedder.ts";
import { TessReranker } from "./TessReranker.ts";
import {
  defaultRoles,
  foldRoleProviderInstanceIds,
  judgeFamilyConflictOnSave,
  makeRoleCaller,
  rolesFromRuntimeConfig,
} from "./TessMindModels.ts";

export class TessMindError extends Schema.TaggedError<TessMindError>()("TessMindError", {
  code: TessMindErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

const KV_ROLES = "mind.roles";
const KV_POLICY = "mind.contextPolicy";
const KV_RETRIEVAL = "mind.retrieval";
const KV_SELECTION = "mind.selection";
const KV_DREAM_PROMPT = "mind.dreamPrompt";
const KV_MOOD = "mind.mood.latest";
const usageKey = (day: string) => `mind.usage.${day}`;
const MOOD_FRESH_MS = 10 * 60_000;
const DREAM_BATCH = 60;
/** A draft request may spend longer than a live turn; it never delays one. */
const PREWARM_BUDGET_MS = 400;
/**
 * How long a warm kept from a partial waits for the turn that was being spoken. Speech becomes a
 * turn within a couple of seconds; anything older is a stale draft and must not be reused.
 */
const PREWARM_TTL_MS = 20_000;
/** A speech fraction shorter than this is noise, not the opening of a turn. */
const PREWARM_MIN_CHARS = 3;
/** A provider cache warm outlives its request, but has a bounded lifetime. */
const VOICE_WARM_DEADLINE_MS = 15_000;
/** A lookup this soon after an injection is treated as the injection having missed. */
const MISS_WINDOW_MS = 90_000;

export interface TessMindContextInput {
  readonly input: string;
  readonly windowText: string;
  readonly mode: "voice" | "chat" | "briefing";
  readonly subject: MemorySubject;
  readonly sessionStart: boolean;
  readonly sessionId?: string;
  readonly sessionSummary?: string | null;
  readonly dreamBriefing?: string | null;
}

/**
 * Starts the voice coordinator's brain on the speech that is still arriving: its turn context and,
 * where the provider has one, its prefix cache. Runs off the voice path and is never awaited.
 */
export type TessVoiceWarm = (input: TessMindPrewarmRequest) => Effect.Effect<void>;

export interface TessMindPolicyTune {
  /** The settings scored as the baseline, in the form proposals carry as `before`. */
  readonly before: string;
  readonly probes: { readonly cheap: number; readonly gate: number };
  readonly baseline: { readonly cheap: PolicyScore; readonly gate: PolicyScore };
  readonly variants: ReadonlyArray<{
    readonly label: string;
    readonly settings: string;
    readonly cheap: PolicyScore;
    readonly gate: PolicyScore | null;
    readonly verdict: ReturnType<typeof policyVerdict>;
  }>;
  readonly bestIndex: number | null;
  readonly stoppedByKillSwitch: boolean;
  readonly ms: number;
}

export class TessMindService extends Context.Service<
  TessMindService,
  {
    readonly ingestTurn: (input: {
      readonly sessionId: string;
      readonly messageId?: string;
      readonly subject: MemorySubject;
      readonly source: "typed" | "voice";
      readonly userText: string;
      readonly recentUserTexts: ReadonlyArray<string>;
      readonly assistantText?: string;
      readonly outcome?: "success" | "failure" | "cancelled";
      /**
       * False for speech that was not aimed at her (overheard, or routed to triage). Such a turn is
       * never judged, so no feedback is recorded about memories it happened to be shown.
       */
      readonly aimedAtTess?: boolean;
    }) => Effect.Effect<void>;
    readonly voiceAffect: (input: {
      readonly subject: MemorySubject;
      readonly features: Readonly<Record<string, number | null>>;
      readonly senseVoiceEmotion?: string | null;
      readonly quarantined?: boolean;
    }) => Effect.Effect<TessMindMoodReading | null, TessMindError>;
    readonly recordSceneDecision: (input: {
      readonly momentId: string;
      readonly sceneState: TessSceneState;
      readonly decision: TessSpeakDecision;
      readonly reaction: TessSceneReaction;
      readonly topic?: string | null;
      readonly app?: string | null;
      readonly time?: string | null;
    }) => Effect.Effect<TessSceneDecisionRecordResponse, TessMindError>;
    readonly sceneThresholds: Effect.Effect<TessSceneThresholds, TessMindError>;
    /** The disk and RAM caps the voice side works inside, as the owner set them. */
    readonly voiceBudget: Effect.Effect<TessVoiceStorageBudget>;
    readonly sceneTolerance: (input: {
      readonly sceneState: TessSceneState;
    }) => Effect.Effect<TessSceneToleranceResponse, TessMindError>;
    readonly localModelOptions: Effect.Effect<TessMindLocalModelsResponse, TessMindError>;
    readonly contextPlan: (input: TessMindContextInput) => Effect.Effect<
      ContextPlan & {
        readonly ms: number;
        /** What retrieval cost the turn, and whether it came from cache or ran out of budget. */
        readonly retrieval: {
          readonly ms: number;
          readonly cacheHit: boolean;
          readonly deadlineHit: boolean;
        };
      }
    >;
    /**
     * Runs retrieval for speech that is still arriving, so the final voice turn starts warm. The
     * warm is held keyed to the voice session with a short TTL, superseded by the next partial,
     * and can start the coordinator brain's own context and provider cache. Fire and forget:
     * nothing a real turn does waits on it.
     */
    readonly prewarmContext: (
      input: TessMindPrewarmRequest,
    ) => Effect.Effect<
      { readonly ms: number; readonly stored: boolean; readonly brain: boolean },
      TessMindError
    >;
    /** The runtime's voice-coordinator warm-up, when a runtime is wired up. */
    readonly setVoiceWarm?: (warm: TessVoiceWarm | null) => void;
    readonly contextPreview: (
      input: Omit<TessMindContextInput, "windowText">,
    ) => Effect.Effect<TessMindContextPreview>;
    readonly search: (input: {
      readonly query: string;
      readonly limit?: number;
      readonly subject: MemorySubject;
    }) => Effect.Effect<
      {
        readonly hits: ReadonlyArray<{
          id: string;
          text: string;
          layer: string;
          relevance: number;
          eventAt: number | null;
        }>;
        readonly facts: ReadonlyArray<ReturnType<MindStores["graph"]["factsAbout"]>[number]>;
        readonly resolved: ReadonlyArray<string>;
      },
      TessMindError
    >;
    readonly dream: (input: { readonly force?: boolean }) => Effect.Effect<TessMindDreamResult>;
    readonly backfillEmbeddings: (limit: number) => Effect.Effect<number>;
    readonly persona: Effect.Effect<TessMindPersona, TessMindError>;
    readonly run: <A>(op: (mind: MindStores) => A) => Effect.Effect<A, TessMindError>;
    /** The mind's eraser for the privacy registry; memory rows go to the memory store's eraser. */
    readonly erase: (input: MindErasure) => Effect.Effect<MindErasureResult, TessMindError>;
    readonly previewErase: (input: MindErasure) => Effect.Effect<MindErasureResult, TessMindError>;
    /** Mind rows that still hold the erasure's tokens or sessions; zero after a clean erase. */
    readonly eraseRemaining: (input: MindErasure) => Effect.Effect<number, TessMindError>;
    readonly roles: Effect.Effect<TessMindRoles, TessMindError>;
    readonly setRoles: (
      roles: ReadonlyArray<TessMindRoleConfig>,
      expectedRevision: number,
    ) => Effect.Effect<TessMindRoles, TessMindError>;
    readonly settings: Effect.Effect<TessMindSettings, TessMindError>;
    readonly updateSettings: (input: {
      readonly contextPolicy?: string;
      readonly retrieval?: string;
      readonly selection?: string;
      readonly dreamPrompt?: string;
      readonly reset?: boolean;
      readonly expectedRevision: number;
    }) => Effect.Effect<TessMindSettings, TessMindError>;
    /** Ids of raw owner turns that can serve as self-probes; never their text. */
    readonly policyProbeIds: Effect.Effect<ReadonlyArray<string>, TessMindError>;
    /** Scores one-knob neighbours of the current settings on sealed probe ids. Writes nothing. */
    readonly tunePolicy: (input: {
      readonly cheapIds: ReadonlyArray<string>;
      readonly gateIds: ReadonlyArray<string>;
      readonly maxVariants: number;
      readonly offset: number;
      readonly stopped: () => boolean;
    }) => Effect.Effect<TessMindPolicyTune, TessMindError>;
    /** Applies an approved knob change only if the settings are still exactly `expected`. */
    readonly applyPolicy: (input: {
      readonly expected: string;
      readonly next: string;
      readonly refId: string;
      readonly summary: string;
    }) => Effect.Effect<TessMindSettings, TessMindError>;
    readonly weekly: Effect.Effect<TessMindWeeklyPage, TessMindError>;
    readonly publish: (event: TessMindEvent) => Effect.Effect<void>;
    readonly events: Stream.Stream<TessMindEvent>;
  }
>()("t3/tess/mind/TessMindService") {}

const parseJson = <T>(text: string | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return { ...fallback, ...(JSON.parse(text) as Partial<T>) };
  } catch {
    return fallback;
  }
};

const sanitizeRetrieval = sanitizeRetrievalSettings;

/** Cross-encoder logits become 0..1 so they can share one scale with calibrated relevance. */
const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit));

/** A retrieval done ahead of the turn, keyed by mode, subject and settings so it cannot go stale. */
interface WarmRetrieval {
  readonly pool: readonly RetrievedMemory[];
  readonly scores: ReadonlyMap<string, number> | null;
  readonly facts: readonly GraphFact[];
  readonly resolved: ResolvedQuery;
}

const embedderDir = (stateDir: string) =>
  process.env.T3_TESS_EMBEDDER_DIR ??
  NodePath.join(stateDir, "tess", "models", "bge-small-en-v1.5");
const rerankerDir = (stateDir: string) =>
  process.env.T3_TESS_RERANKER_DIR ??
  NodePath.join(stateDir, "tess", "models", "ms-marco-MiniLM-L-6-v2");
// Voice skips the cross-encoder to keep its first word fast; text pays for it, off the deadline.
const RERANK_POOL = 30;

export const layer = Layer.effect(
  TessMindService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const { stateDir } = yield* ServerConfig;
    const liveOption = yield* Effect.serviceOption(TessLiveAwarenessService);
    const callRole = yield* makeRoleCaller;
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    const sidecar = yield* Effect.serviceOption(TessVoiceSidecar);
    const externalGrader = yield* configuredCallEval;
    const callEvalScoreFrom = Effect.fn("TessMind.callEvalScoreFrom")(function* (
      thresholds: SceneThresholds,
      scene: SceneState,
    ) {
      if (Option.isNone(httpClientOption)) return null;
      const supervised = Option.isSome(sidecar) ? yield* sidecar.value.graderEndpoint : null;
      const target = supervised ?? externalGrader;
      if (!target) return null;
      return yield* scoreVoiceCalls({
        ...target,
        client: httpClientOption.value,
        thresholds,
        scene,
      });
    });
    const events = yield* PubSub.unbounded<TessMindEvent>();
    const dreaming = yield* Ref.make(false);
    const fail = (code: TessMindErrorCode) => (error: unknown) =>
      new TessMindError({
        code,
        detail: error instanceof Error ? error.message : String(error),
      });

    const run = <A>(op: (mind: MindStores) => A) =>
      kernel.run((stores) => op(stores.mind)).pipe(Effect.mapError(fail("unavailable")));

    // The embedder is optional: without its model files Tess keeps working on FTS alone.
    const embedder = yield* Effect.cached(
      Effect.tryPromise({
        try: () => {
          const dir = embedderDir(stateDir);
          if (!NodeFS.existsSync(NodePath.join(dir, "tokenizer.json")))
            return Promise.resolve(null);
          return TessEmbedder.load(dir);
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)),
    );
    const embedQuery = (text: string) =>
      embedder.pipe(
        Effect.flatMap((e) =>
          e
            ? Effect.tryPromise({ try: () => e.embedQuery(text), catch: () => null }).pipe(
                Effect.orElseSucceed(() => undefined),
              )
            : Effect.undefined,
        ),
      );

    // Scope prototypes, embedded once; without the embedder scopes fall back to shared words.
    const scopeVectors = yield* Effect.cached(
      embedder.pipe(
        Effect.flatMap((e) =>
          e
            ? Effect.tryPromise({
                try: () =>
                  e.embedPassages(PREFERENCE_SCOPE_NAMES.map((n) => PREFERENCE_SCOPES[n]!)),
                catch: () => null,
              }).pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(null),
        ),
      ),
    );
    const semanticPreferenceBank = yield* Effect.cached(
      embedder.pipe(
        Effect.flatMap((e) =>
          e
            ? Effect.tryPromise({
                try: async () => {
                  const groups = SEMANTIC_PREFERENCE_PROTOTYPES;
                  const counts = [
                    groups.preference.length,
                    groups.dislike.length,
                    groups.constraint.length,
                    groups.negative.length,
                  ];
                  const vectors = await e.embedPassages([
                    ...groups.preference,
                    ...groups.dislike,
                    ...groups.constraint,
                    ...groups.negative,
                  ]);
                  const take = (index: number) => {
                    const at = counts.slice(0, index).reduce((a, b) => a + b, 0);
                    return vectors.slice(at, at + counts[index]!);
                  };
                  const preference = take(0);
                  const dislike = take(1);
                  const constraint = take(2);
                  const negative = take(3);
                  const centroidOf = (vectors: readonly Float32Array[]) => {
                    const out = new Float32Array(vectors[0]?.length ?? 0);
                    for (const vector of vectors)
                      for (let i = 0; i < out.length; i++) out[i]! += vector[i]! / vectors.length;
                    return out;
                  };
                  return {
                    preference,
                    dislike,
                    constraint,
                    negative,
                    preferenceCenter: centroidOf(preference),
                    dislikeCenter: centroidOf(dislike),
                    constraintCenter: centroidOf(constraint),
                    positiveCenter: centroidOf([...preference, ...dislike, ...constraint]),
                    negativeCenter: centroidOf(negative),
                  };
                },
                catch: () => null,
              }).pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(null),
        ),
      ),
    );

    /** Embeds stated preferences and records where each applies. */
    const scopePreferences = Effect.fn("TessMindService.scopePreferences")(function* (
      preferences: ReadonlyArray<{
        readonly id: string;
        readonly statement: string;
        readonly embedding?: Float32Array | undefined;
      }>,
    ) {
      if (preferences.length === 0) return;
      const e = yield* embedder;
      const prototypes = yield* scopeVectors;
      const missing = preferences.flatMap((p) => (p.embedding ? [] : [{ preference: p }]));
      const embedded =
        e && prototypes && missing.length > 0
          ? yield* Effect.tryPromise({
              try: () => e.embedPassages(missing.map((m) => m.preference.statement)),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => null))
          : null;
      const vectors = preferences.map(
        (p) => p.embedding ?? embedded?.[missing.findIndex((m) => m.preference.id === p.id)],
      );
      yield* run((mind) =>
        preferences.forEach((p, i) => {
          const vector = vectors[i];
          mind.owner.setScope(p.id, scopesFor(p.statement, vector, prototypes), vector);
        }),
      ).pipe(Effect.ignore);
    });

    // Optional too: without its model files retrieval keeps the hybrid order.
    const reranker = yield* Effect.cached(
      Effect.tryPromise({
        try: () => {
          const dir = rerankerDir(stateDir);
          if (!NodeFS.existsSync(NodePath.join(dir, "tokenizer.json")))
            return Promise.resolve(null);
          return TessReranker.load(dir);
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)),
    );
    /** Cross-encoder scores in 0..1 per memory, or none when the model is not installed. */
    const rerankScores = (
      query: string,
      memories: ReadonlyArray<{ readonly id: string; readonly text: string }>,
    ): Effect.Effect<ReadonlyMap<string, number> | null> =>
      reranker.pipe(
        Effect.flatMap((r) =>
          r && memories.length > 1
            ? Effect.tryPromise({
                try: () =>
                  r.score(
                    query,
                    memories.map((m) => m.text),
                  ),
                catch: () => null,
              }).pipe(
                Effect.map((scores) => {
                  const out = new Map<string, number>();
                  memories.forEach((m, i) => out.set(m.id, sigmoid(scores[i] ?? 0)));
                  return out;
                }),
                Effect.orElseSucceed(() => null),
              )
            : Effect.succeed(null),
        ),
      );
    /** Reorders memories by the cross-encoder, keeping `limit`; unchanged without it. */
    const rerank = <M extends { readonly id: string; readonly text: string }>(
      query: string,
      memories: ReadonlyArray<M>,
      limit: number,
    ) =>
      rerankScores(query, memories).pipe(
        Effect.map((scores) =>
          scores === null
            ? memories.slice(0, limit)
            : memories
                .map((m) => ({ m, s: scores.get(m.id) ?? 0 }))
                .toSorted((a, b) => b.s - a.s)
                .slice(0, limit)
                .map((x) => x.m),
        ),
      );

    /**
     * Warm results from partial transcripts and repeated turns. The key carries the whole policy, so
     * a tuned knob or a different mode can never reuse a result computed under other settings.
     */
    const speculation = new SpeculativeRetrieval<WarmRetrieval>({
      maxEntries: 12,
      ttlMs: 120_000,
      minChars: 8,
    });
    const warmKey = (mode: string, subject: string, settings: PolicySettings, sessionId?: string) =>
      JSON.stringify([
        mode,
        subject,
        mode === "voice" ? (sessionId ?? DEFAULT_TESS_SESSION_ID) : null,
        policySettingsJson(settings),
      ]);

    /** The runtime registers here, so a partial can start the coordinator brain as well. */
    let voiceWarm: TessVoiceWarm | null = null;
    const setVoiceWarm: TessMindService["Service"]["setVoiceWarm"] = (warm) => {
      voiceWarm = warm;
    };
    // A background warm outlives the request that asked for it, and dies with the service.
    const warmScope = yield* Effect.scope;

    /** What the last turn put in front of the model, per subject, so the reply can be scored against it. */
    const lastInjection = yield* Ref.make<
      ReadonlyMap<
        string,
        {
          readonly ids: readonly string[];
          readonly words: readonly ReadonlySet<string>[];
          readonly at: number;
        }
      >
    >(new Map());

    /**
     * A rolled-back knob change restores exactly the settings it replaced. The same handler serves
     * every settings system, so an accepted automatic change and an owner edit both reverse.
     */
    yield* run((mind) => {
      const revert = (before: string | null) => {
        if (!before) return;
        const previous = parseJson<Partial<PolicySettings>>(before, {});
        if (previous.contextPolicy)
          mind.kv.set(KV_POLICY, JSON.stringify(sanitizeContextPolicy(previous.contextPolicy)));
        if (previous.retrieval)
          mind.kv.set(KV_RETRIEVAL, JSON.stringify(sanitizeRetrieval(previous.retrieval)));
        if (previous.selection)
          mind.kv.set(KV_SELECTION, JSON.stringify(sanitizeSelectionSettings(previous.selection)));
      };
      for (const system of ["rsi", "context-policy", "retrieval"] as const)
        mind.reviews.register(system, {
          revert: (refId) => revert(mind.reviews.find(system, refId)?.before ?? null),
        });
    }).pipe(Effect.orElseSucceed(() => undefined));

    /** Query understanding, then one wide scan. The caller bounds it; nothing here waits. */
    const retrieveFor = Effect.fn("TessMindService.retrieveFor")(function* (input: {
      text: string;
      queryEmbedding: Float32Array | undefined;
      subject: MemorySubject;
      mode: "voice" | "chat" | "briefing";
      retrieval: RetrievalSettings;
      selection: SelectionSettings;
      recent: readonly string[];
      now: number;
    }) {
      const modeSelection = selectionForMode(input.mode, input.selection);
      const resolved = yield* run((mind) =>
        resolveQuery({
          query: input.text,
          recentTurns: input.recent,
          graph: mind.graph,
          subject: input.subject,
          now: input.now,
          settings: modeSelection,
        }),
      );
      const result = yield* run((mind) =>
        mind.retriever.retrieve({
          query: resolved.text,
          queryEmbedding: input.queryEmbedding,
          subject: input.subject,
          limit: modeSelection.poolSize,
          settings: input.retrieval,
          now: input.now,
        }),
      );
      const scores =
        input.mode === "voice" ? null : yield* rerankScores(resolved.text, result.memories);
      return {
        pool: result.memories,
        scores,
        facts: result.facts,
        resolved,
      } satisfies WarmRetrieval;
    });

    /** Keeps what earns its bytes, trimmed to the slot's per-item budget, and nothing more. */
    const pickMemories = (input: {
      readonly retrieval: WarmRetrieval;
      readonly query: string;
      readonly mode: "voice" | "chat" | "briefing";
      readonly knobs: ContextPolicyKnobs;
      readonly selection: SelectionSettings;
      readonly priors: ReadonlyMap<string, number>;
    }): ReadonlyArray<SelectedMemory> => {
      const slot = input.knobs.slots.memories;
      const itemBytes = input.mode === "voice" ? slot.voiceItemBytes : slot.textItemBytes;
      const budget = input.mode === "voice" ? slot.voiceBytes : slot.textBytes;
      const trimBytes = Math.max(
        60,
        itemBytes > 0 ? Math.min(itemBytes, budget - 10) : budget - 10,
      );
      return selectMemories({
        candidates: input.retrieval.pool.map((m) => ({
          id: m.id,
          text: m.text,
          relevance: m.relevance,
          score: m.score,
          rerank: input.retrieval.scores?.get(m.id) ?? null,
          pinned: m.pinned,
          created: m.created,
          eventAt: m.eventAt,
        })),
        query: input.query,
        settings: selectionForSlot(input.mode, input.selection, slot.maxItems),
        usefulness: (id) => input.priors.get(id) ?? 0.5,
        bytesOf: (c) => Buffer.byteLength(snippet(c.text, input.query, trimBytes)),
        budgetBytes: budget,
      }).selected;
    };

    const publish = (event: TessMindEvent) => PubSub.publish(events, event).pipe(Effect.ignore);

    const readSettings = run((mind) => {
      const policy = mind.kv.get(KV_POLICY);
      const retrieval = mind.kv.get(KV_RETRIEVAL);
      const selection = mind.kv.get(KV_SELECTION);
      const prompt = mind.kv.get(KV_DREAM_PROMPT);
      return {
        policy: sanitizeContextPolicy(
          parseJson<ContextPolicyKnobs>(policy?.value, DEFAULT_CONTEXT_POLICY),
        ),
        retrieval: sanitizeRetrieval(parseJson(retrieval?.value, DEFAULT_RETRIEVAL_SETTINGS)),
        selection: sanitizeSelectionSettings(
          parseJson<SelectionSettings>(selection?.value, DEFAULT_SELECTION_SETTINGS),
        ),
        dreamPrompt: prompt?.value || DREAM_V2_SYSTEM_PROMPT,
        revision:
          (policy?.revision ?? 0) +
          (retrieval?.revision ?? 0) +
          (selection?.revision ?? 0) +
          (prompt?.revision ?? 0),
      };
    });

    const roles = Effect.gen(function* () {
      const defaults = yield* Option.match(serverSettings, {
        onNone: () => Effect.succeed(defaultRoles()),
        onSome: (service) =>
          service.getSettings.pipe(
            Effect.map((current) =>
              rolesFromRuntimeConfig(resolveTessEnvironmentSettings(current).tessRuntime),
            ),
            Effect.orElseSucceed(defaultRoles),
          ),
      });
      return yield* run((mind) => {
        const stored = mind.kv.get(KV_ROLES);
        if (!stored) return defaults;
        const parsed = JSON.parse(stored.value) as TessMindRoles["roles"];
        const byRole = new Map(parsed.map((role) => [role.role, role]));
        return {
          revision: stored.revision,
          roles: foldRoleProviderInstanceIds(
            defaults.roles.map((role) => byRole.get(role.role) ?? role),
          ),
        };
      });
    });

    const dayOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 10);
    const recordUsage = (completion: { inputTokens: number; outputTokens: number }) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        run((mind) => {
          const day = dayOf(now);
          const current = parseJson(mind.kv.get(usageKey(day))?.value, {
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
          });
          mind.kv.set(
            usageKey(day),
            JSON.stringify({
              calls: current.calls + 1,
              inputTokens: current.inputTokens + completion.inputTokens,
              outputTokens: current.outputTokens + completion.outputTokens,
            }),
          );
        }),
      ).pipe(Effect.ignore);

    const ingestTurn: TessMindService["Service"]["ingestTurn"] = Effect.fn(
      "TessMindService.ingestTurn",
    )(function* (input) {
      const turnAt = yield* Clock.currentTimeMillis;
      if (input.aimedAtTess === false)
        yield* Ref.update(lastInjection, (current) => {
          const next = new Map(current);
          next.delete(input.subject);
          return next;
        });
      const signals = classifyTurn({
        text: input.userText,
        recentUserTexts: input.recentUserTexts,
      });
      const appraisal = yield* kernel
        .run((stores) => {
          const { mind, memory } = stores;
          const provenance = {
            source: input.source,
            sessionId: input.sessionId,
            messageId: input.messageId,
          };
          const user = mind.events.append({
            kind: "turn.user",
            subject: input.subject,
            provenance,
            payload: { text: input.userText.slice(0, 2000) },
          });
          const flag = (
            kind: Parameters<typeof mind.events.append>[0]["kind"],
            payload: Record<string, unknown> = {},
          ) =>
            mind.events.append({
              kind,
              subject: input.subject,
              provenance,
              payload: { turn: user.id, ...payload },
            });
          if (signals.correction) flag("signal.correction", { text: input.userText.slice(0, 400) });
          if (signals.repeat) flag("signal.repeat");
          if (signals.cancel || input.outcome === "cancelled") flag("signal.cancel");
          if (input.outcome === "failure") flag("signal.failure");
          if (input.outcome === "success") flag("signal.success");
          if (input.assistantText)
            mind.events.append({
              kind: "turn.assistant",
              subject: input.subject,
              provenance,
              payload: { text: input.assistantText.slice(0, 2000), turn: user.id },
            });
          // Episodes carry provenance; only a verified owner turn may become owner memory.
          const assistantSplit = input.assistantText
            ? splitAssistantMemory(input.assistantText)
            : null;
          const episodeText = `${input.source === "voice" ? "Said" : "Typed"}: ${annotateRelativeDates(input.userText.slice(0, 600), turnAt)}${assistantSplit ? ` → Tess: ${assistantSplit.inline}` : ""}`;
          const episode = memory.remember({
            // Relative dates get their absolute date, so the memory still says when months later.
            text: episodeText,
            kind: "episodic",
            layer: "episodic",
            scope: TESS_OWNER_MEMORY_SCOPE,
            provenance: `${input.source}:${input.sessionId}`,
            subject: input.subject,
            confidence: 0.6,
          });
          mind.retriever.setMeta(episode, {
            eventAt: turnAt,
            sessionId: input.sessionId,
            messageId: input.messageId ?? episode,
            source: input.source,
          });
          const storedEpisodeText = memory.locate(episode)?.text ?? episodeText;
          // Long replies continue in separately anchored chunks; short exchanges stay together.
          const replyContext = redact(input.userText).replace(/\s+/g, " ").slice(0, 80);
          const continued: { id: string; text: string }[] = [];
          const continuation = assistantSplit?.continuation ?? "";
          for (const [index, chunk] of (continuation
            ? assistantMemoryChunks(continuation)
            : []
          ).entries()) {
            const text = `Tess (continued, replying to "${replyContext}"): ${chunk}`;
            const id = memory.remember({
              text,
              kind: "episodic",
              layer: "episodic",
              scope: TESS_OWNER_MEMORY_SCOPE,
              provenance: `${input.source}:${input.sessionId}`,
              subject: input.subject,
              confidence: index === 0 ? 0.55 : 0.5,
            });
            mind.retriever.setMeta(id, {
              eventAt: turnAt + index + 1,
              sessionId: input.sessionId,
              messageId: input.messageId ?? episode,
              source: `${input.source}:assistant`,
            });
            continued.push({ id, text: memory.locate(id)?.text ?? text });
          }
          const preferences: {
            id: string;
            statement: string;
            embedding?: Float32Array | undefined;
          }[] = [];
          if (input.subject !== "unknown") {
            const evidence = [episode];
            for (const preference of extractPreferences(input.userText)) {
              if (containsSecretLike(preference.statement)) continue;
              const observed = mind.owner.observePreference({
                preference,
                subject: input.subject,
                evidence,
                confidence: 0.75,
              });
              if (observed.change !== "ignored")
                preferences.push({ id: observed.trait.id, statement: observed.trait.statement });
            }
            if (signals.lengthPreference)
              mind.owner.observe({
                facet: "answer_style",
                key: "length",
                statement:
                  signals.lengthPreference === "short"
                    ? "Prefers short answers"
                    : "Prefers detailed answers",
                subject: input.subject,
                evidence,
                confidence: 0.6,
              });
          }
          const event = signals.correction
            ? "owner_correction"
            : input.outcome === "failure"
              ? signals.repeat
                ? "repeat_failure"
                : "task_failure"
              : input.outcome === "success"
                ? "task_success"
                : signals.praise
                  ? "praise"
                  : null;
          if (event) mind.persona.appraise(event, input.userText.slice(0, 80));
          return { episode, episodeText: storedEpisodeText, event, preferences, continued };
        })
        .pipe(Effect.option);
      if (Option.isSome(appraisal)) {
        let preferenceRows = appraisal.value.preferences;
        const e = yield* embedder;
        if (e && input.subject !== "unknown" && input.aimedAtTess !== false) {
          const bank = yield* semanticPreferenceBank;
          const deterministic = new Set(
            extractPreferences(input.userText).map((preference) => preference.statement),
          );
          const sentenceTexts =
            deterministic.size < 4
              ? semanticPreferenceCandidates(input.userText, deterministic)
              : [];
          const sentenceVectors =
            bank && sentenceTexts.length > 0
              ? yield* Effect.tryPromise({
                  try: () => e.embedPassages(sentenceTexts),
                  catch: () => null,
                }).pipe(Effect.orElseSucceed(() => null))
              : null;
          if (bank && sentenceVectors) {
            const semantic = extractSemanticPreferences(
              input.userText,
              sentenceVectors,
              bank,
              deterministic,
            )
              .filter((match) => !deterministic.has(match.preference.statement))
              .slice(0, Math.max(0, 4 - deterministic.size));
            if (semantic.length > 0) {
              const vectorByStatement = new Map(
                sentenceTexts.map(
                  (sentence, index) => [sentence.slice(0, 240), sentenceVectors[index]] as const,
                ),
              );
              const observed = yield* run((mind) =>
                semantic.flatMap((match) => {
                  const result = mind.owner.observePreference({
                    preference: match.preference,
                    subject: input.subject,
                    evidence: [appraisal.value.episode],
                    confidence: match.confidence,
                  });
                  return result.change === "ignored"
                    ? []
                    : [
                        {
                          id: result.trait.id,
                          statement: result.trait.statement,
                          embedding: vectorByStatement.get(match.preference.statement),
                        },
                      ];
                }),
              ).pipe(Effect.orElseSucceed(() => []));
              preferenceRows = [...preferenceRows, ...observed];
            }
          }
        }
        yield* scopePreferences(preferenceRows);
        if (e) {
          const { episode, continued } = appraisal.value;
          const vector = yield* Effect.tryPromise({
            try: () =>
              e.embedPassages([appraisal.value.episodeText, ...continued.map((c) => c.text)]),
            catch: () => null,
          }).pipe(Effect.option);
          if (Option.isSome(vector))
            yield* run((mind) => {
              mind.retriever.setEmbedding(episode, vector.value[0]!);
              continued.forEach((c, i) => mind.retriever.setEmbedding(c.id, vector.value[i + 1]!));
            }).pipe(Effect.ignore);
        }
        if (appraisal.value.event) {
          const p = yield* persona.pipe(Effect.option);
          if (Option.isSome(p)) yield* publish({ type: "persona_changed", persona: p.value });
        }
      }
      // Score the reply against what the turn actually injected. Only ids and signal names are
      // kept; the reply's words are used here and then dropped.
      const snapshot =
        input.aimedAtTess === false
          ? undefined
          : (yield* Ref.get(lastInjection)).get(input.subject);
      if (snapshot) {
        yield* Ref.update(lastInjection, (current) => {
          const next = new Map(current);
          next.delete(input.subject);
          return next;
        });
        const judged = (input.assistantText?.trim().length ?? 0) > 0;
        const reply = contentWords(input.assistantText ?? "");
        const used: string[] = [];
        const unused: string[] = [];
        snapshot.words.forEach((words, i) => {
          const id = snapshot.ids[i];
          if (!id) return;
          const shared = [...words].filter((w) => reply.has(w)).length;
          (shared >= 2 ? used : unused).push(id);
        });
        yield* run((mind) => {
          // Without a reply there is nothing to judge: an unanswered turn must not mark its
          // memories unused, or the prior would drift down on every silent turn.
          if (judged && used.length > 0)
            mind.injection.record({
              subject: input.subject,
              memoryIds: used,
              signal: "used",
              at: turnAt,
            });
          if (judged && unused.length > 0)
            mind.injection.record({
              subject: input.subject,
              memoryIds: unused,
              signal: "unused",
              at: turnAt,
            });
          // A correction on a turn that carried memories is evidence about those memories.
          if (signals.correction && snapshot.ids.length > 0)
            mind.injection.record({
              subject: input.subject,
              memoryIds: snapshot.ids,
              signal: "corrected",
              at: turnAt,
            });
        }).pipe(Effect.ignore);
      }
    });

    const latestMood = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      run((mind) => {
        const stored = mind.kv.get(KV_MOOD);
        if (!stored) return null;
        const parsed = JSON.parse(stored.value) as { at: number; reading: MoodReading };
        return now - parsed.at <= MOOD_FRESH_MS ? parsed.reading : null;
      }),
    );

    const persona = Effect.gen(function* () {
      const mood = yield* latestMood.pipe(Effect.orElseSucceed(() => null));
      return yield* run((mind) => ({
        ...mind.persona.read({ ownerMood: mood }),
        expressiveness: mind.persona.expressiveness,
      }));
    });

    // Overheard speech must not shift his baseline either.
    const voiceAffect: TessMindService["Service"]["voiceAffect"] = (input) =>
      input.quarantined
        ? Effect.succeed(null)
        : Effect.flatMap(Clock.currentTimeMillis, (now) =>
            run((mind) => {
              const reading = mind.mood.observe(input.subject, {
                features: input.features,
                senseVoiceEmotion: input.senseVoiceEmotion ?? null,
              });
              mind.events.append({
                kind: "voice.affect",
                subject: input.subject,
                provenance: { source: "voice" },
                payload: { status: reading.status, cues: reading.cues, arousalZ: reading.arousalZ },
              });
              if (input.subject === "owner")
                mind.kv.set(KV_MOOD, JSON.stringify({ at: now, reading }));
              return reading;
            }),
          );

    const recordSceneDecision: TessMindService["Service"]["recordSceneDecision"] = (input) =>
      run((mind) => {
        const event = mind.sceneDecisions.record(input);
        return { id: event.id, moment_id: event.momentId, recorded: true as const };
      });

    const sceneThresholds: TessMindService["Service"]["sceneThresholds"] = run((mind) =>
      mind.sceneDecisions.thresholds(),
    );

    /**
     * The caps the voice side works inside. They live in server settings so the owner sets them
     * once and every voice tier reads the same number; without settings the measured defaults hold.
     */
    const voiceBudget: TessMindService["Service"]["voiceBudget"] = Effect.gen(function* () {
      const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const caps = yield* Option.match(settings, {
        onNone: () =>
          Effect.succeed({
            storageCapMb: DEFAULT_TESS_VOICE_STORAGE_CAP_MB,
            ramCapMb: DEFAULT_TESS_VOICE_RAM_CAP_MB,
          }),
        onSome: (service) =>
          service.getSettings.pipe(
            Effect.map((current) => ({
              storageCapMb: current.tessRuntime.voiceStorageCapMb,
              ramCapMb: current.tessRuntime.voiceRamCapMb,
            })),
            Effect.orElseSucceed(() => ({
              storageCapMb: DEFAULT_TESS_VOICE_STORAGE_CAP_MB,
              ramCapMb: DEFAULT_TESS_VOICE_RAM_CAP_MB,
            })),
          ),
      });
      return voiceStorageBudget(caps);
    });

    const sceneTolerance: TessMindService["Service"]["sceneTolerance"] = (input) =>
      run((mind) => ({
        scene_state: input.sceneState,
        tolerance: mind.proactivity.tolerance(input.sceneState),
      }));

    const localModelOptions: TessMindService["Service"]["localModelOptions"] = Effect.gen(
      function* () {
        const roleList = yield* roles;
        const baseUrls = [
          ...new Set(roleList.roles.map((role) => role.localBaseUrl.trim()).filter(Boolean)),
        ];
        const endpoints = yield* Effect.forEach(
          baseUrls.slice(0, 8),
          (baseUrl) =>
            Effect.gen(function* () {
              const unreachable = (detail: string) => ({
                baseUrl,
                reachable: false as const,
                models: [],
                detail,
              });
              if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(baseUrl))
                return unreachable("not a loopback endpoint");
              if (Option.isNone(httpClientOption))
                return unreachable("local model server is not answering");
              const responseResult = yield* httpClientOption.value
                .execute(HttpClientRequest.get(`${baseUrl.replace(/\/+$/, "")}/models`))
                .pipe(
                  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
                  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                  Effect.timeoutOption("1500 millis"),
                  Effect.option,
                );
              const response =
                Option.isSome(responseResult) && Option.isSome(responseResult.value)
                  ? responseResult.value.value
                  : null;
              if (!response) return unreachable("local model server is not answering");
              if (response.status < 200 || response.status >= 300)
                return unreachable(`local model server returned HTTP ${response.status}`);
              const json = yield* response.json.pipe(Effect.option);
              if (Option.isNone(json))
                return unreachable("local model server returned invalid JSON");
              const list = Array.isArray(json.value)
                ? json.value
                : Array.isArray((json.value as { data?: unknown }).data)
                  ? (json.value as { data: unknown[] }).data
                  : [];
              const models = list
                .map((entry) =>
                  typeof entry === "string"
                    ? entry
                    : typeof (entry as { id?: unknown })?.id === "string"
                      ? (entry as { id: string }).id
                      : null,
                )
                .filter((id): id is string => Boolean(id))
                .slice(0, 100);
              return { baseUrl, reachable: true as const, models, detail: null };
            }),
          { concurrency: 1 },
        );
        return { endpoints };
      },
    );

    const contextPlan: TessMindService["Service"]["contextPlan"] = Effect.fn(
      "TessMindService.contextPlan",
    )(function* (input) {
      const started = yield* Clock.currentTimeMillis;
      const settings = yield* readSettings.pipe(Effect.option);
      const knobs = Option.isSome(settings) ? settings.value.policy : DEFAULT_CONTEXT_POLICY;
      const retrieval = Option.isSome(settings)
        ? settings.value.retrieval
        : DEFAULT_RETRIEVAL_SETTINGS;
      const selection = Option.isSome(settings)
        ? settings.value.selection
        : DEFAULT_SELECTION_SETTINGS;
      const personal = input.subject !== "unknown";
      const [queryEmbedding, now, mood, prototypes] = yield* Effect.all(
        [
          personal && retrieval.mode !== "fts" ? embedQuery(input.input) : Effect.undefined,
          personal && Option.isSome(liveOption)
            ? liveOption.value
                .contextSummary({ limit: input.mode === "voice" ? 2 : 4 })
                .pipe(Effect.orElseSucceed(() => ""))
            : Effect.succeed(""),
          latestMood.pipe(Effect.orElseSucceed(() => null)),
          personal ? scopeVectors : Effect.succeed(null),
        ],
        { concurrency: "unbounded" },
      );
      const candidates = yield* run((mind) => {
        const out: ContextCandidate[] = [];
        const reading = mind.persona.read({ ownerMood: input.subject === "owner" ? mood : null });
        out.push({ slot: "tess_state", id: "tess_state", text: reading.line, subject: "system" });
        if (!personal) return out;
        if (now)
          out.push({
            slot: "now",
            id: "now",
            text: now,
            subject: input.subject,
            observedAt: started,
          });
        if (mood && input.subject === "owner")
          out.push({
            slot: "owner_mood",
            id: "owner_mood",
            text: `${mood.cues.join(", ")}${mood.inference ? `; ${mood.inference}` : ""}`,
            subject: "owner",
            notable: mood.status === "notable",
          });
        // Stated preferences go through their own scope-matched slot, not the always-on card.
        const card = mind.owner.card({
          maxBytes: input.mode === "voice" ? 120 : 420,
          facets: TRAIT_FACETS.filter((f) => !PREFERENCE_FACETS.includes(f)),
        });
        if (card.text)
          out.push({
            slot: "profile",
            id: "owner_card",
            text: card.text,
            subject: "owner",
            sourceIds: card.traitIds,
          });
        if (input.sessionSummary)
          out.push({
            slot: "session_summary",
            id: "session_summary",
            text: input.sessionSummary,
            subject: input.subject,
          });
        const proactivityShift =
          input.mode !== "voice" && input.subject === "owner"
            ? mind.proactivity.latestDreamBriefing(started)
            : null;
        const dreamBriefingText = [input.dreamBriefing, proactivityShift]
          .filter((part): part is string => Boolean(part && part.trim().length > 0))
          .join(" ");
        if (dreamBriefingText)
          out.push({
            slot: "dream_briefing",
            id: "dream_briefing",
            text: dreamBriefingText,
            subject: input.subject,
          });
        const preferences = mind.owner.relevantPreferences({
          subject: input.subject,
          query: input.input,
          queryScopes: scopesFor(input.input, queryEmbedding, prototypes),
          queryEmbedding,
          limit: 6,
        });
        out.push(
          ...preferenceCandidates({
            preferences: preferences.map((p) => ({
              id: p.trait.id,
              statement: p.trait.statement,
              relevance: p.relevance,
              evidence: p.trait.evidence,
            })),
            query: input.input,
            mode: input.mode,
            knobs,
            subject: input.subject,
          }),
        );
        for (const s of mind.skills.match(input.input, input.subject, 1))
          out.push({
            slot: "skills",
            id: s.id,
            text: `To delegate ${s.trigger}, brief the agent: ${s.steps.join(" → ")}${s.failures ? ` (failed ${s.failures}× before)` : ""}`,
            subject: input.subject,
            relevance: 0.7,
          });
        return out;
      }).pipe(Effect.orElseSucceed((): ContextCandidate[] => []));

      // Retrieval is the only part of the plan that can run long, so it is the only part with a
      // deadline. A warm result from a partial transcript skips it entirely; when the budget runs
      // out the turn keeps what is ready and never waits.
      const recent = input.windowText
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(-4);
      const key = warmKey(
        input.mode,
        input.subject,
        {
          contextPolicy: knobs,
          retrieval,
          selection,
        },
        input.sessionId,
      );
      const retrievalStarted = yield* Clock.currentTimeMillis;
      const warm = speculation.get(key, input.input, retrievalStarted);
      let found = warm?.value ?? null;
      let cacheHit = found !== null;
      let deadlineHit = false;
      if (!found) {
        const budget = deadlineFor(input.mode);
        const got = yield* retrieveFor({
          text: input.input,
          queryEmbedding,
          subject: input.subject,
          mode: input.mode,
          retrieval,
          selection,
          recent,
          now: started,
        }).pipe(
          Effect.timeoutOption(`${budget} millis`),
          Effect.orElseSucceed(() => Option.none<WarmRetrieval>()),
        );
        if (Option.isSome(got)) {
          found = got.value;
          speculation.put(key, input.input, got.value, retrievalStarted);
        } else deadlineHit = true;
      }
      if (found) {
        const selectionQuery = [input.input, expandQueryLexicon(input.input)]
          .filter(Boolean)
          .join(" ");
        const priors = yield* run((mind) =>
          mind.injection.usefulnessOf(found!.pool.map((m) => m.id)),
        ).pipe(Effect.orElseSucceed((): ReadonlyMap<string, number> => new Map()));
        candidates.push(
          ...memoryCandidates({
            // Re-refined against the final words even on a warm hit: the draft is only a prefix.
            memories: pickMemories({
              retrieval: found,
              query: selectionQuery,
              mode: input.mode,
              knobs,
              selection,
              priors,
            }),
            query: selectionQuery,
            mode: input.mode,
            knobs,
            subject: input.subject,
          }),
        );
        for (const f of found.facts)
          candidates.push({
            slot: "graph",
            id: f.id,
            text: f.fact,
            subject: input.subject,
            relevance: 0.8,
            observedAt: f.validFrom ?? f.recorded,
          });
      }
      const retrievalMs = (yield* Clock.currentTimeMillis) - retrievalStarted;
      const plan = planContext({
        mode: input.mode,
        turnSubject: input.subject,
        isSessionStart: input.sessionStart,
        windowText: input.windowText,
        candidates,
        knobs,
        now: started,
      });
      const injected = plan.decisions.filter((d) => d.included && d.slot === "memories");
      if (injected.length > 0) {
        const texts = new Map(
          candidates.filter((c) => c.slot === "memories").map((c) => [c.id, c.text] as const),
        );
        yield* Ref.update(lastInjection, (current) =>
          new Map(current).set(input.subject, {
            ids: injected.map((d) => d.id),
            words: injected.map((d) => contentWords(texts.get(d.id) ?? "")),
            at: started,
          }),
        );
      }
      return {
        ...plan,
        ms: (yield* Clock.currentTimeMillis) - started,
        retrieval: { ms: retrievalMs, cacheHit, deadlineHit },
      };
    });

    /**
     * The voice side sends partials debounced, so the newest for a session
     * replaces the one before and a warm no turn claims inside `PREWARM_TTL_MS` is discarded.
     * Nothing is written — it runs on speech that may have been overheard.
     */
    const prewarmContext: TessMindService["Service"]["prewarmContext"] = Effect.fn(
      "TessMindService.prewarmContext",
    )(function* (input) {
      const started = yield* Clock.currentTimeMillis;
      // A draft is worth less than a turn: give it room, but never the turn's own deadline.
      const text = input.text.trim();
      if (text.length < PREWARM_MIN_CHARS) return { ms: 0, stored: false, brain: false };
      const settings = yield* readSettings;
      const warm = yield* retrieveFor({
        text,
        queryEmbedding: settings.retrieval.mode !== "fts" ? yield* embedQuery(text) : undefined,
        subject: "owner",
        mode: "voice",
        retrieval: settings.retrieval,
        selection: settings.selection,
        recent: [],
        now: started,
      }).pipe(
        Effect.timeoutOption(`${PREWARM_BUDGET_MS} millis`),
        Effect.orElseSucceed(() => Option.none<WarmRetrieval>()),
      );
      const stored = Option.isSome(warm);
      if (Option.isSome(warm))
        speculation.put(
          warmKey(
            "voice",
            "owner",
            {
              contextPolicy: settings.policy,
              retrieval: settings.retrieval,
              selection: settings.selection,
            },
            input.sessionId,
          ),
          text,
          warm.value,
          started,
          PREWARM_TTL_MS,
        );
      // The brain is the slow half, and a spoken turn must not inherit that cost: ask it in the
      // background under a hard deadline, and answer this request now either way.
      const brainWarm = voiceWarm;
      if (brainWarm !== null)
        yield* Effect.forkIn(
          brainWarm({ ...input, text }).pipe(
            Effect.timeoutOption(`${VOICE_WARM_DEADLINE_MS} millis`),
            Effect.ignore({ log: true }),
          ),
          warmScope,
        );
      return {
        ms: (yield* Clock.currentTimeMillis) - started,
        stored,
        brain: brainWarm !== null,
      };
    });

    const contextPreview: TessMindService["Service"]["contextPreview"] = (input) =>
      contextPlan({ ...input, windowText: "" }).pipe(
        Effect.map((plan) => ({
          text: plan.sources.map((s) => `${s.name}: ${s.text}`).join("\n"),
          bytes: plan.bytes,
          decisions: plan.decisions,
          ms: plan.ms,
        })),
      );

    const search: TessMindService["Service"]["search"] = Effect.fn("TessMindService.search")(
      function* (input) {
        const settings = yield* readSettings;
        const embedding =
          settings.retrieval.mode !== "fts" ? yield* embedQuery(input.query) : undefined;
        const limit = input.limit ?? 6;
        const retrievalQuery = [input.query, expandQueryLexicon(input.query)]
          .filter(Boolean)
          .join(" ");
        const result = yield* run((mind) =>
          mind.retriever.retrieve({
            query: retrievalQuery,
            queryEmbedding: embedding,
            subject: input.subject,
            limit: Math.max(limit * 2, RERANK_POOL),
            settings: {
              ...settings.retrieval,
              minRelevance: Math.min(settings.retrieval.minRelevance, 0.4),
            },
          }),
        );
        const memories = yield* rerank(input.query, result.memories, limit);
        // A deep-recall lookup right after an injection means the injection did not answer him.
        yield* Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.flatMap(Ref.get(lastInjection), (current) => {
            const snapshot = current.get(input.subject);
            if (!snapshot || now - snapshot.at > MISS_WINDOW_MS) return Effect.void;
            return run((mind) =>
              mind.injection.record({
                subject: input.subject,
                memoryIds: snapshot.ids,
                signal: "missed",
                at: now,
              }),
            ).pipe(Effect.ignore);
          }),
        );
        return {
          hits: memories.map((m) => ({
            id: m.id,
            text: m.text,
            layer: m.layer,
            relevance: Number(m.relevance.toFixed(3)),
            eventAt: m.eventAt,
          })),
          facts: result.facts,
          resolved: result.expandedTerms,
        };
      },
    );

    const backfillEmbeddings: TessMindService["Service"]["backfillEmbeddings"] = Effect.fn(
      "TessMindService.backfillEmbeddings",
    )(function* (limit: number) {
      const e = yield* embedder;
      if (!e) return 0;
      // Preferences a dream inferred have no scope yet.
      const unscoped = yield* run((mind) => mind.owner.unscopedPreferences(limit)).pipe(
        Effect.orElseSucceed(() => []),
      );
      yield* scopePreferences(unscoped);
      const missing = yield* run((mind) => mind.retriever.missingEmbeddings(limit)).pipe(
        Effect.orElseSucceed(() => []),
      );
      if (missing.length === 0) return 0;
      const vectors = yield* Effect.tryPromise({
        try: () => e.embedPassages(missing.map((m) => m.text)),
        catch: () => null,
      }).pipe(Effect.option);
      if (Option.isNone(vectors)) return 0;
      yield* run((mind) =>
        missing.forEach((m, i) => mind.retriever.setEmbedding(m.id, vectors.value[i]!)),
      ).pipe(Effect.ignore);
      return missing.length;
    });

    const dream: TessMindService["Service"]["dream"] = Effect.fn("TessMindService.dream")(
      function* (input) {
        const started = performance.now();
        const result = (
          status: TessMindDreamResult["status"],
          extra: Partial<TessMindDreamResult>,
        ): TessMindDreamResult => ({
          status,
          model: "none",
          sources: 0,
          applied: 0,
          rejected: 0,
          skipped: 0,
          ms: performance.now() - started,
          detail: null,
          ...extra,
        });
        if (yield* Ref.getAndSet(dreaming, true))
          return result("skipped", { detail: "already dreaming" });
        return yield* Effect.gen(function* () {
          /**
           * The night's deterministic calibration, gated. Each change is one review-journal entry,
           * scored against the sealed held-out calls before and after: a change that costs a call
           * he made, or invents one he did not, is rolled back through that same entry. The grader
           * is the voice lab's; when it is away the change stands, unscored.
           */
          const consolidateDeterministic = Effect.fn("TessMindService.consolidateDeterministic")(
            function* (actor: string) {
              const priorThresholds = yield* run((mind) => mind.sceneDecisions.thresholds());
              const before = new Map(
                yield* Effect.forEach(
                  SCENE_STATES,
                  (scene) =>
                    callEvalScoreFrom(priorThresholds, scene).pipe(
                      Effect.map((score) => [scene, score] as const),
                    ),
                  { concurrency: SCENE_STATES.length },
                ),
              );
              const outcome = yield* run((mind) => ({
                scene: mind.dream.consolidateSceneDecisions({ actor }),
                proactivity: mind.dream.consolidateProactivity({ actor }),
              }));
              const entries = [
                ...(outcome.scene?.entry ? [outcome.scene.entry] : []),
                ...(outcome.proactivity?.entry ? [outcome.proactivity.entry] : []),
              ];
              if (outcome.scene?.entry) {
                const { entry, thresholds } = outcome.scene;
                const changedScenes = SCENE_STATES.filter(
                  (scene) =>
                    priorThresholds.name_fusion_threshold[scene] !==
                    thresholds.name_fusion_threshold[scene],
                );
                const verdicts = yield* Effect.forEach(
                  changedScenes,
                  (scene) =>
                    callEvalScoreFrom(thresholds, scene).pipe(
                      Effect.map((score) => compareCallEval(before.get(scene) ?? null, score)),
                    ),
                  { concurrency: SCENE_STATES.length },
                );
                const verdict = verdicts.find((verdict) => !verdict.keep);
                if (verdict) {
                  const rolled = yield* run((mind) =>
                    mind.reviews.decide({
                      id: entry.id,
                      decision: "rollback",
                      expectedRevision: entry.revision,
                      reason: verdict.reason,
                    }),
                  ).pipe(Effect.orElseSucceed(() => null));
                  if (rolled) entries[0] = rolled;
                } else {
                  const kept = yield* run((mind) =>
                    mind.reviews.decide({
                      id: entry.id,
                      decision: "accept",
                      expectedRevision: entry.revision,
                      reason:
                        verdicts.map(({ reason }) => reason).join("\n") ||
                        "Name-fusion thresholds unchanged.",
                    }),
                  ).pipe(Effect.orElseSucceed(() => null));
                  if (kept) entries[0] = kept;
                }
              }
              yield* Effect.forEach(
                entries,
                (entry) => publish({ type: "review_changed", entry }),
                { discard: true },
              );
              return entries;
            },
          );
          const ready = yield* kernel
            .run((stores) => {
              const control = stores.dreamControl.get();
              if (!control.settings.enabled && !input.force) return null;
              if (control.status === "running") return null;
              const ids = stores.mind.retriever.conversationMemoryIds("owner", 500);
              return {
                allowRemote: control.settings.allowRemote,
                rows: ids.flatMap((id) => {
                  const memory = stores.memory.locate(id);
                  return memory ? [memory] : [];
                }),
              };
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (!ready) return result("skipped", { detail: "dreaming is off" });
          const settings = yield* readSettings;
          const roleList = yield* roles;
          const config = roleList.roles.find((r) => r.role === "dream")!;
          const sources = ready.rows
            .filter((m) => !m.text.startsWith("Tess (continued"))
            .toSorted((a, b) => b.created - a.created)
            .slice(0, DREAM_BATCH)
            .toSorted((a, b) => a.created - b.created)
            .map((m) => ({ id: m.id, text: m.text, at: m.created, layer: m.layer }));
          if (sources.length < 2) {
            yield* consolidateDeterministic("dream:deterministic");
            return result("skipped", { detail: "not enough new memories" });
          }
          const completion = yield* callRole({
            config,
            system: settings.dreamPrompt,
            user: dreamV2Prompt(sources),
            maxTokens: 1500,
            allowRemote: ready.allowRemote,
          });
          if (!completion) {
            yield* consolidateDeterministic("dream:deterministic");
            return result("failed", {
              sources: sources.length,
              detail: "no dream model available",
            });
          }
          yield* recordUsage(completion);
          const parsed = parseDreamV2(completion.text, sources);
          const applied = yield* run((mind) => {
            const outcome = mind.dream.apply({
              ops: parsed.ops,
              subject: "owner",
              scope: TESS_OWNER_MEMORY_SCOPE,
              actor: `dream:${completion.model}`,
            });
            const sceneDecisionOutcome = mind.dream.consolidateSceneDecisions({
              actor: `dream:${completion.model}`,
            });
            const proactivityOutcome = mind.dream.consolidateProactivity({
              actor: `dream:${completion.model}`,
            });
            const entries = [
              ...outcome.applied,
              ...(sceneDecisionOutcome?.entry ? [sceneDecisionOutcome.entry] : []),
              ...(proactivityOutcome?.entry ? [proactivityOutcome.entry] : []),
            ];
            mind.events.append({
              kind: "dream.run",
              subject: "owner",
              provenance: { source: "dream" },
              payload: {
                model: completion.model,
                sources: sources.length,
                applied: entries.length,
                rejected: parsed.rejected.length,
                skipped: outcome.skipped.length,
                ...(sceneDecisionOutcome?.processedCount
                  ? { sceneDecisionOutcomes: sceneDecisionOutcome.processedCount }
                  : {}),
                ...(proactivityOutcome?.processedCount
                  ? { proactivityFeedback: proactivityOutcome.processedCount }
                  : {}),
              },
            });
            return { ...outcome, applied: entries };
          });
          for (const entry of applied.applied) yield* publish({ type: "review_changed", entry });
          const done = result("completed", {
            model: completion.model,
            sources: sources.length,
            applied: applied.applied.length,
            rejected: parsed.rejected.length,
            skipped: applied.skipped.length,
          });
          yield* publish({ type: "dream_finished", result: done });
          return done;
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              result("failed", { detail: error instanceof Error ? error.message : String(error) }),
            ),
          ),
          Effect.ensuring(Ref.set(dreaming, false)),
        );
      },
    );

    const setRoles: TessMindService["Service"]["setRoles"] = Effect.fn("TessMindService.setRoles")(
      function* (list: ReadonlyArray<TessMindRoleConfig>, expectedRevision: number) {
        const current = yield* roles;
        const storedJudge = yield* run((mind) => {
          const stored = mind.kv.get(KV_ROLES);
          if (!stored) return false;
          const parsed = JSON.parse(stored.value) as TessMindRoles["roles"];
          return parsed.some((role) => role.role === "judge");
        });
        const runtimeJudge = yield* Option.match(serverSettings, {
          onNone: () => Effect.succeed(false),
          onSome: (service) =>
            service.getSettings.pipe(
              Effect.map((settings) => {
                const judge =
                  resolveTessEnvironmentSettings(settings).tessRuntime.roleModels.evalJudge;
                return (
                  judge !== undefined &&
                  judge !== null &&
                  (String(judge.instanceId) !== TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID ||
                    judge.model !== TESS_MIND_JUDGE_MODEL)
                );
              }),
              Effect.orElseSucceed(() => false),
            ),
        });
        const conflict = judgeFamilyConflictOnSave(list, current.roles, {
          judgeExplicitlySaved: storedJudge || runtimeJudge,
        });
        if (conflict) return yield* new TessMindError({ code: "invalid", detail: conflict });
        const requiredRoles = new Set(defaultRoles().roles.map((role) => role.role));
        const seen = new Set<string>();
        for (const r of list) {
          if (!requiredRoles.has(r.role) || seen.has(r.role))
            return yield* new TessMindError({
              code: "invalid",
              detail: "Roles must name each background job exactly once.",
            });
          seen.add(r.role);
          if (r.backend === "subscription" && (!r.providerInstanceId?.trim() || !r.model?.trim()))
            return yield* new TessMindError({
              code: "invalid",
              detail: "Cloud roles need an explicit provider and model.",
            });
          if (
            r.backend === "local" &&
            !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(r.localBaseUrl)
          )
            return yield* new TessMindError({
              code: "invalid",
              detail: "Local role endpoints must be loopback.",
            });
        }
        if (seen.size !== requiredRoles.size)
          return yield* new TessMindError({
            code: "invalid",
            detail: "Roles must name each background job exactly once.",
          });
        yield* run((mind) => mind.kv.set(KV_ROLES, JSON.stringify(list), expectedRevision)).pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- Kernel errors may include private role settings.
              new TessMindError({
                code: "conflict",
                detail: "Roles changed since they were read.",
              }),
          ),
        );
        return yield* roles;
      },
    );

    const settingsView = readSettings.pipe(
      Effect.map((s) => ({
        contextPolicy: JSON.stringify(s.policy),
        retrieval: JSON.stringify(s.retrieval),
        selection: JSON.stringify(s.selection),
        dreamPrompt: s.dreamPrompt,
        revision: s.revision,
      })),
    );

    const updateSettings: TessMindService["Service"]["updateSettings"] = Effect.fn(
      "TessMindService.updateSettings",
    )(function* (input: Parameters<TessMindService["Service"]["updateSettings"]>[0]) {
      const changedAt = yield* Clock.currentTimeMillis;
      const current = yield* readSettings;
      if (current.revision !== input.expectedRevision)
        return yield* new TessMindError({
          code: "conflict",
          detail: "Settings changed since they were read.",
        });
      yield* run((mind) => {
        const before = policySettingsJson({
          contextPolicy: current.policy,
          retrieval: current.retrieval,
          selection: current.selection,
        });
        if (input.reset) {
          mind.kv.set(KV_POLICY, JSON.stringify(DEFAULT_CONTEXT_POLICY));
          mind.kv.set(KV_RETRIEVAL, JSON.stringify(DEFAULT_RETRIEVAL_SETTINGS));
          mind.kv.set(KV_SELECTION, JSON.stringify(DEFAULT_SELECTION_SETTINGS));
          mind.kv.set(KV_DREAM_PROMPT, "");
        }
        if (input.selection !== undefined)
          mind.kv.set(
            KV_SELECTION,
            JSON.stringify(
              sanitizeSelectionSettings(parseJson(input.selection, DEFAULT_SELECTION_SETTINGS)),
            ),
          );
        if (input.contextPolicy !== undefined)
          mind.kv.set(
            KV_POLICY,
            JSON.stringify(
              sanitizeContextPolicy(parseJson(input.contextPolicy, DEFAULT_CONTEXT_POLICY)),
            ),
          );
        if (input.retrieval !== undefined)
          mind.kv.set(
            KV_RETRIEVAL,
            JSON.stringify(
              sanitizeRetrieval(parseJson(input.retrieval, DEFAULT_RETRIEVAL_SETTINGS)),
            ),
          );
        if (input.dreamPrompt !== undefined) mind.kv.set(KV_DREAM_PROMPT, input.dreamPrompt);
        mind.reviews.record({
          system: input.contextPolicy !== undefined ? "context-policy" : "retrieval",
          refId: `settings:${changedAt}`,
          summary: input.reset ? "Reset mind settings to defaults" : "Owner changed mind settings",
          before,
          after: null,
          evidence: [],
          actor: "owner",
          status: "applied",
        });
      });
      const view = yield* settingsView;
      yield* publish({ type: "settings_changed", revision: view.revision });
      return view;
    });

    const currentPolicy = readSettings.pipe(
      Effect.map((s) =>
        policySettingsJson({
          contextPolicy: s.policy,
          retrieval: s.retrieval,
          selection: s.selection,
        }),
      ),
    );

    const policyProbeIds = run((mind) => mind.policyProbes().probes.map((p) => p.id));

    const tunePolicy: TessMindService["Service"]["tunePolicy"] = Effect.fn(
      "TessMindService.tunePolicy",
    )(function* (input) {
      const started = yield* Clock.currentTimeMillis;
      const current = yield* readSettings;
      const base: PolicySettings = {
        contextPolicy: current.policy,
        retrieval: current.retrieval,
        selection: current.selection,
      };
      // Feedback the mind collected about its own injections: a prior, never a gate.
      const usefulness = yield* run((mind) => (id: string) => mind.injection.usefulness(id)).pipe(
        Effect.orElseSucceed(() => (_id: string) => 0.5),
      );
      const { probes, sessionOf } = yield* run((mind) => mind.policyProbes());
      const byId = new Map(probes.map((p) => [p.id, p]));
      const pick = (ids: ReadonlyArray<string>) => ids.flatMap((id) => byId.get(id) ?? []);
      const cheap = pick(input.cheapIds);
      const gate = pick(input.gateIds);
      const vectors = new Map<string, Float32Array | undefined>();
      if (base.retrieval.mode !== "fts")
        for (const p of [...cheap, ...gate]) vectors.set(p.id, yield* embedQuery(p.text));
      const cache: RetrievalCache = new Map();
      const score = Effect.fn("TessMindService.scorePolicy")(function* (
        set: ReadonlyArray<PolicyProbe>,
        settings: PolicySettings,
      ) {
        const results = [];
        for (const probe of set) {
          const rerankScores = probeRerank.get(probe.id);
          results.push(
            yield* run((mind) =>
              scorePolicyProbe({
                retriever: mind.retriever,
                probe,
                queryEmbedding: vectors.get(probe.id),
                settings,
                sessionOf,
                cache,
                usefulness,
                ...(rerankScores !== undefined ? { rerankScores } : {}),
              }),
            ),
          );
          // Each probe is a synchronous scan; let live turns in between them.
          yield* Effect.yieldNow;
        }
        return summarizePolicy(results);
      });
      // The cross-encoder is the same for every variant, so it runs once per probe, capped, and
      // only when its model is installed; variants then differ in how they weight it.
      const probeRerank = new Map<string, ReadonlyMap<string, number>>();
      const selectorPool = selectionForMode("chat", base.selection).poolSize;
      let rerankBudget = 24;
      for (const probe of [...cheap, ...gate]) {
        if (rerankBudget <= 0) break;
        const pool = yield* run(
          (mind) =>
            mind.retriever.retrieve({
              query: probe.text,
              queryEmbedding: vectors.get(probe.id),
              subject: "owner",
              limit: selectorPool,
              settings: base.retrieval,
              now: probe.at,
              excludeIds: new Set([probe.id]),
            }).memories,
        );
        const scores = yield* rerankScores(probe.text, pool);
        if (scores) probeRerank.set(probe.id, scores);
        rerankBudget--;
        yield* Effect.yieldNow;
      }
      const baseline = { cheap: yield* score(cheap, base), gate: yield* score(gate, base) };
      const all = policyNeighbors(base);
      const chosen = Array.from(
        { length: Math.min(input.maxVariants, all.length) },
        (_, i) => all[(input.offset + i) % all.length]!,
      );
      const variants: Array<TessMindPolicyTune["variants"][number]> = [];
      let stoppedByKillSwitch = false;
      for (const v of chosen) {
        if (input.stopped()) {
          stoppedByKillSwitch = true;
          break;
        }
        const c = yield* score(cheap, v);
        const cheapVerdict = policyVerdict(baseline.cheap, c, "cheap");
        const g = cheapVerdict.accepted ? yield* score(gate, v) : null;
        variants.push({
          label: v.label,
          settings: policySettingsJson(v),
          cheap: c,
          gate: g,
          verdict: g ? policyVerdict(baseline.gate, g, "gate") : cheapVerdict,
        });
      }
      let bestIndex: number | null = null;
      variants.forEach((v, i) => {
        if (
          v.gate &&
          v.verdict.accepted &&
          (bestIndex === null || v.verdict.delta > variants[bestIndex]!.verdict.delta)
        )
          bestIndex = i;
      });
      return {
        before: policySettingsJson(base),
        probes: { cheap: cheap.length, gate: gate.length },
        baseline,
        variants,
        bestIndex,
        stoppedByKillSwitch,
        ms: (yield* Clock.currentTimeMillis) - started,
      } satisfies TessMindPolicyTune;
    });

    const applyPolicy: TessMindService["Service"]["applyPolicy"] = Effect.fn(
      "TessMindService.applyPolicy",
    )(function* (input) {
      if ((yield* currentPolicy) !== input.expected)
        return yield* new TessMindError({
          code: "conflict",
          detail: "Mind settings changed since this proposal was made.",
        });
      const next = parseJson<Partial<PolicySettings>>(input.next, {});
      if (!next.contextPolicy || !next.retrieval || !next.selection)
        return yield* new TessMindError({
          code: "invalid",
          detail: "Proposal settings are incomplete.",
        });
      yield* run((mind) => {
        mind.kv.set(KV_POLICY, JSON.stringify(sanitizeContextPolicy(next.contextPolicy!)));
        mind.kv.set(KV_RETRIEVAL, JSON.stringify(sanitizeRetrieval(next.retrieval!)));
        mind.kv.set(KV_SELECTION, JSON.stringify(sanitizeSelectionSettings(next.selection!)));
        mind.reviews.record({
          system: "rsi",
          refId: input.refId,
          summary: input.summary,
          before: input.expected,
          after: input.next,
          evidence: [],
          actor: "rsi",
          status: "applied",
        });
      });
      const view = yield* settingsView;
      yield* publish({ type: "settings_changed", revision: view.revision });
      return view;
    });

    const weekly = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      run((mind): TessMindWeeklyPage => {
        const since = now - 7 * 86_400_000;
        const counts = mind.events.counts(since);
        const skills = mind.skills.list("owner");
        const traits = mind.owner.list("owner");
        const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
        for (let d = 0; d < 7; d++) {
          const day = dayOf(now - d * 86_400_000);
          const u = parseJson(mind.kv.get(usageKey(day))?.value, {
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
          });
          usage.calls += u.calls;
          usage.inputTokens += u.inputTokens;
          usage.outputTokens += u.outputTokens;
        }
        const missing = mind.retriever.missingEmbeddings(10_000).length;
        return {
          since,
          events: counts,
          reviews: mind.reviews.counts(since),
          corrections: counts["signal.correction"] ?? 0,
          tasksCompleted: counts["signal.success"] ?? 0,
          graph: mind.graph.stats("owner"),
          skills: {
            active: skills.filter((s) => s.status === "active").length,
            candidate: skills.filter((s) => s.status === "candidate").length,
          },
          traits: {
            inferred: traits.filter((t) => t.status === "inferred").length,
            confirmed: traits.filter((t) => t.status === "confirmed").length,
          },
          embeddings: { indexed: 0, missing },
          modelCalls: usage,
          ledgerOk: mind.events.verify().ok,
        };
      }),
    );

    return TessMindService.of({
      ingestTurn,
      recordSceneDecision,
      sceneThresholds,
      voiceBudget,
      sceneTolerance,
      localModelOptions,
      voiceAffect,
      contextPlan,
      prewarmContext,
      setVoiceWarm,
      contextPreview,
      search,
      dream,
      backfillEmbeddings,
      persona,
      run,
      erase: Effect.fn("TessMindService.erase")((input: MindErasure) =>
        run((mind) => mind.erase(input)),
      ),
      previewErase: Effect.fn("TessMindService.previewErase")((input: MindErasure) =>
        run((mind) => mind.previewErase(input)),
      ),
      eraseRemaining: Effect.fn("TessMindService.eraseRemaining")((input: MindErasure) =>
        run((mind) => mind.remaining(input)),
      ),
      roles,
      setRoles,
      settings: settingsView,
      updateSettings,
      policyProbeIds,
      tunePolicy,
      applyPolicy,
      weekly,
      publish,
      events: Stream.fromPubSub(events),
    });
  }),
);
