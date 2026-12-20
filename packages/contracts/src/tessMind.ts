import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Tess's mind: the shared plumbing (events, provenance, subjects, review journal) plus memory
// retrieval, the knowledge graph, skills, the owner model, persona and the context policy.

export const TessMindSubject = Schema.String.check(
  Schema.isPattern(/^(owner|unknown|guest:[^\s:]+)$/),
);
export type TessMindSubject = typeof TessMindSubject.Type;
export const TESS_MIND_TERRA_PROVIDER_INSTANCE_ID = "codex";
export const TESS_MIND_TERRA_MODEL = "gpt-6.1-terra";
/** The judge defaults to Muse Ember; the working roles stay on Terra. */
export const TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID = "muse";
export const TESS_MIND_JUDGE_MODEL = "muse-ember-1.1";
/** Devin's SWE tier is no longer a default; it stays available as an explicit role pick. */

export const TessMindRole = Schema.Literals(["dream", "scout", "researcher", "reviewer", "judge"]);
export type TessMindRole = typeof TessMindRole.Type;

/** `brain` = whatever brain the owner configured; `local` = a loopback model. */
/** `subscription` runs the role on its own provider instance and model, e.g. Codex or Devin ACP. */
export const TessMindRoleBackend = Schema.Literals(["subscription", "brain", "local", "off"]);
export type TessMindRoleBackend = typeof TessMindRoleBackend.Type;

export const TessMindRoleConfig = Schema.Struct({
  role: TessMindRole,
  backend: TessMindRoleBackend,
  /** Loopback OpenAI-compatible endpoint used by `local` and as the fallback for `brain`. */
  localBaseUrl: Schema.String.check(Schema.isMaxLength(300)),
  localModel: Schema.String.check(Schema.isMaxLength(300)),
  providerInstanceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type TessMindRoleConfig = typeof TessMindRoleConfig.Type;

export const TessMindRoles = Schema.Struct({
  roles: Schema.Array(TessMindRoleConfig),
  revision: Schema.Int,
});
export type TessMindRoles = typeof TessMindRoles.Type;

export const TessMindRolesUpdateRequest = Schema.Struct({
  roles: Schema.Array(TessMindRoleConfig),
  expectedRevision: Schema.Int,
});

export const TessMindReviewSystem = Schema.Literals([
  "dream",
  "graph",
  "skill",
  "trait",
  "context-policy",
  "retrieval",
  "persona",
  "proactivity",
  "scene-decision",
  "rsi",
  "scratch",
]);
export const TessMindReviewStatus = Schema.Literals([
  "pending",
  "applied",
  "accepted",
  "rejected",
  "rolled_back",
]);
export const TessMindReviewEntry = Schema.Struct({
  id: Schema.String,
  created: Schema.Number,
  system: TessMindReviewSystem,
  refId: Schema.String,
  summary: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  evidence: Schema.Array(Schema.String),
  actor: Schema.String,
  status: TessMindReviewStatus,
  decided: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  revision: Schema.Int,
});
export type TessMindReviewEntry = typeof TessMindReviewEntry.Type;

export const TessMindReviewDecisionRequest = Schema.Struct({
  id: Schema.String,
  decision: Schema.Literals(["accept", "reject", "rollback"]),
  expectedRevision: Schema.Int,
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
});

export const TessMindTrait = Schema.Struct({
  id: Schema.String,
  facet: Schema.Literals([
    "preference",
    "answer_style",
    "rhythm",
    "vocabulary",
    "annoyance",
    "constraint",
    "relationship",
  ]),
  key: Schema.String,
  statement: Schema.String,
  subject: Schema.String,
  confidence: Schema.Number,
  evidence: Schema.Array(Schema.String),
  status: Schema.Literals(["inferred", "confirmed", "rejected", "superseded"]),
  firstSeen: Schema.Number,
  lastSeen: Schema.Number,
  revision: Schema.Int,
});
export type TessMindTrait = typeof TessMindTrait.Type;

export const TessMindTraitDecisionRequest = Schema.Struct({
  id: Schema.String,
  decision: Schema.Literals(["confirm", "reject"]),
  expectedRevision: Schema.Int,
});

export const TessMindGraphEntity = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  subject: Schema.String,
  summary: Schema.String,
});
export const TessMindGraphFact = Schema.Struct({
  id: Schema.String,
  src: Schema.String,
  rel: Schema.String,
  dst: Schema.String,
  fact: Schema.String,
  validFrom: Schema.NullOr(Schema.Number),
  validTo: Schema.NullOr(Schema.Number),
  invalidated: Schema.NullOr(Schema.Number),
  sources: Schema.Array(Schema.String),
  confidence: Schema.Number,
});
export const TessMindGraphResponse = Schema.Struct({
  entities: Schema.Array(TessMindGraphEntity),
  facts: Schema.Array(TessMindGraphFact),
});
export const TessMindGraphRequest = Schema.Struct({
  entity: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  includeHistory: Schema.optionalKey(Schema.Boolean),
});

export const TessMindSkill = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  trigger: Schema.String,
  steps: Schema.Array(Schema.String),
  status: Schema.Literals(["candidate", "active", "retired"]),
  version: Schema.Int,
  successes: Schema.Int,
  failures: Schema.Int,
});
export const TessMindSkillRetireRequest = Schema.Struct({ id: Schema.String });

export const TessMindPersona = Schema.Struct({
  emotion: Schema.String,
  intensity: Schema.Number,
  reason: Schema.NullOr(Schema.String),
  direction: Schema.String,
  line: Schema.String,
  expressiveness: Schema.Number,
});
export type TessMindPersona = typeof TessMindPersona.Type;

export const TessMindAppraiseRequest = Schema.Struct({
  event: Schema.Literals([
    "task_success",
    "task_failure",
    "absurd_success",
    "risky_action",
    "good_news",
    "bad_news",
    "owner_correction",
    "praise",
    "repeat_failure",
    "curious_problem",
  ]),
  reason: Schema.String.check(Schema.isMaxLength(200)),
});
export const TessMindExpressivenessRequest = Schema.Struct({
  value: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});

export const TessMindVoiceAffectRequest = Schema.Struct({
  subject: TessMindSubject,
  features: Schema.Record(Schema.String, Schema.NullOr(Schema.Finite)),
  senseVoiceEmotion: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  /** Overheard speech: the reading is not taken and the baseline does not move. */
  quarantined: Schema.optionalKey(Schema.Boolean),
});
export const TessMindMoodReading = Schema.Struct({
  status: Schema.Literals(["insufficient-baseline", "typical", "notable"]),
  samples: Schema.Int,
  cues: Schema.Array(Schema.String),
  arousalZ: Schema.NullOr(Schema.Number),
  inference: Schema.NullOr(Schema.String),
});
export type TessMindMoodReading = typeof TessMindMoodReading.Type;

export const TessMindSearchRequest = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(500)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
});
export const TessMindSearchHit = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  layer: Schema.String,
  relevance: Schema.Number,
  eventAt: Schema.NullOr(Schema.Number),
});
export const TessMindSearchResponse = Schema.Struct({
  hits: Schema.Array(TessMindSearchHit),
  facts: Schema.Array(TessMindGraphFact),
  resolved: Schema.Array(Schema.String),
});

export const TessMindContextPreviewRequest = Schema.Struct({
  input: Schema.String.check(Schema.isMaxLength(4000)),
  mode: Schema.Literals(["voice", "chat", "briefing"]),
  subject: Schema.optionalKey(TessMindSubject),
  sessionStart: Schema.optionalKey(Schema.Boolean),
});
/** A partial transcript the voice side sends while he is still talking; it debounces these. */
export const TessMindPrewarmRequest = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
});
export type TessMindPrewarmRequest = typeof TessMindPrewarmRequest.Type;
export const TessMindPrewarmResponse = Schema.Struct({
  ms: Schema.Number,
  /** The memory warm was held for the next voice turn of this session. */
  stored: Schema.Boolean,
  /** The voice coordinator's brain was asked to warm its turn context and provider cache. */
  brain: Schema.Boolean,
});
export type TessMindPrewarmResponse = typeof TessMindPrewarmResponse.Type;
export const TessMindContextDecision = Schema.Struct({
  slot: Schema.String,
  id: Schema.String,
  included: Schema.Boolean,
  reason: Schema.String,
  bytes: Schema.Int,
});
export const TessMindContextPreview = Schema.Struct({
  text: Schema.String,
  bytes: Schema.Int,
  decisions: Schema.Array(TessMindContextDecision),
  ms: Schema.Number,
});
export type TessMindContextPreview = typeof TessMindContextPreview.Type;

/** Policy and retrieval knobs, as JSON text; the server sanitizes every value into a safe range. */
export const TessMindSettings = Schema.Struct({
  contextPolicy: Schema.String,
  retrieval: Schema.String,
  selection: Schema.String,
  dreamPrompt: Schema.String,
  revision: Schema.Int,
});
export type TessMindSettings = typeof TessMindSettings.Type;
export const TessMindSettingsUpdateRequest = Schema.Struct({
  contextPolicy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
  retrieval: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  selection: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  dreamPrompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8_000))),
  reset: Schema.optionalKey(Schema.Boolean),
  expectedRevision: Schema.Int,
});

export const TessMindDreamRequest = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
});
export const TessMindDreamResult = Schema.Struct({
  status: Schema.Literals(["completed", "skipped", "failed"]),
  model: Schema.String,
  sources: Schema.Int,
  applied: Schema.Int,
  rejected: Schema.Int,
  skipped: Schema.Int,
  ms: Schema.Number,
  detail: Schema.NullOr(Schema.String),
});
export type TessMindDreamResult = typeof TessMindDreamResult.Type;

export const TessSceneState = Schema.Literals(["owner_alone", "others_present", "on_call"]);
export type TessSceneState = typeof TessSceneState.Type;
export const TessSpeakDecision = Schema.Literals([
  "answer",
  "micro_ack",
  "soft_offer",
  "park",
  "silent",
]);
export type TessSpeakDecision = typeof TessSpeakDecision.Type;
export const TessSceneReaction = Schema.Literals(["engaged", "ignored", "not_now", "repeated"]);
export type TessSceneReaction = typeof TessSceneReaction.Type;

export const TessSceneThresholdMap = Schema.Struct({
  owner_alone: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  others_present: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  on_call: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
export type TessSceneThresholdMap = typeof TessSceneThresholdMap.Type;
export const TessSceneThresholds = Schema.Struct({
  name_fusion_threshold: TessSceneThresholdMap,
  speak_threshold: TessSceneThresholdMap,
});
export type TessSceneThresholds = typeof TessSceneThresholds.Type;

/** Ids and labels only: the voice side sends what happened, never audio or transcript text. */
export const TessSceneDecisionRecordRequest = Schema.Struct({
  moment_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  scene_state: TessSceneState,
  decision: TessSpeakDecision,
  reaction: TessSceneReaction,
  topic: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
  app: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
  time: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
});
export type TessSceneDecisionRecordRequest = typeof TessSceneDecisionRecordRequest.Type;
export const TessSceneDecisionRecordResponse = Schema.Struct({
  id: Schema.String,
  moment_id: Schema.String,
  recorded: Schema.Literal(true),
});
export type TessSceneDecisionRecordResponse = typeof TessSceneDecisionRecordResponse.Type;

/**
 * The voice side's disk tiers from the scene-and-name design (§4): every tier has a hard cap, and
 * eviction is by value rather than age. `storageCapMb` bounds the total; the tier caps are the
 * split that keeps one tier from eating it.
 */
export const TessVoiceStorageTier = Schema.Literals([
  "live",
  "learning_clips",
  "call_templates",
  "voice_profiles",
  "scene_graph",
  "models",
  "logs",
]);
export type TessVoiceStorageTier = typeof TessVoiceStorageTier.Type;
export const TessVoiceStorageTierCap = Schema.Struct({
  capMb: Schema.Int,
  /** How the tier stays inside its cap, in the owner's words. */
  policy: Schema.String,
});
export type TessVoiceStorageTierCap = typeof TessVoiceStorageTierCap.Type;
export const TessVoiceStorageBudget = Schema.Struct({
  /** Everything the voice side may keep on disk, across every tier. */
  storageCapMb: Schema.Int,
  /** RAM the local voice models may hold at once. */
  ramCapMb: Schema.Int,
  tiers: Schema.Record(TessVoiceStorageTier, TessVoiceStorageTierCap),
});
export type TessVoiceStorageBudget = typeof TessVoiceStorageBudget.Type;

/** The tier split measured for him: about 1.5 GB in total, flat over time. */
export const voiceStorageBudget = (input: {
  readonly storageCapMb: number;
  readonly ramCapMb: number;
}): TessVoiceStorageBudget => ({
  storageCapMb: input.storageCapMb,
  ramCapMb: input.ramCapMb,
  tiers: {
    live: { capMb: 15, policy: "RAM only; promoted to a clip when it teaches something" },
    learning_clips: {
      capMb: 300,
      policy: "value = hardness x diversity x recency; near-duplicates dropped",
    },
    call_templates: { capMb: 4, policy: "256 per person, farthest-point selection" },
    voice_profiles: { capMb: 8, policy: "64 exemplars per person; unnamed guests drop after 24 h" },
    scene_graph: {
      capMb: 200,
      policy: "raw moments 30 days, then daily, weekly and monthly summaries; pinned rows kept",
    },
    models: { capMb: 900, policy: "current plus one rollback; candidates go after the gate" },
    logs: { capMb: 50, policy: "rotated" },
  },
});

export const TessSceneToleranceResponse = Schema.Struct({
  scene_state: TessSceneState,
  tolerance: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
export type TessSceneToleranceResponse = typeof TessSceneToleranceResponse.Type;

export const TessMindLocalModelEndpoint = Schema.Struct({
  baseUrl: Schema.String,
  reachable: Schema.Boolean,
  models: Schema.Array(Schema.String),
  detail: Schema.NullOr(Schema.String),
});
export type TessMindLocalModelEndpoint = typeof TessMindLocalModelEndpoint.Type;
export const TessMindLocalModelsResponse = Schema.Struct({
  endpoints: Schema.Array(TessMindLocalModelEndpoint),
});
export type TessMindLocalModelsResponse = typeof TessMindLocalModelsResponse.Type;

export const TessMindWeeklyPage = Schema.Struct({
  since: Schema.Number,
  events: Schema.Record(Schema.String, Schema.Int),
  reviews: Schema.Record(Schema.String, Schema.Int),
  corrections: Schema.Int,
  tasksCompleted: Schema.Int,
  graph: Schema.Struct({ entities: Schema.Int, liveFacts: Schema.Int, closedFacts: Schema.Int }),
  skills: Schema.Struct({ active: Schema.Int, candidate: Schema.Int }),
  traits: Schema.Struct({ inferred: Schema.Int, confirmed: Schema.Int }),
  embeddings: Schema.Struct({ indexed: Schema.Int, missing: Schema.Int }),
  modelCalls: Schema.Struct({
    calls: Schema.Int,
    inputTokens: Schema.Int,
    outputTokens: Schema.Int,
  }),
  ledgerOk: Schema.Boolean,
});
export type TessMindWeeklyPage = typeof TessMindWeeklyPage.Type;

export const TessMindEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("review_changed"), entry: TessMindReviewEntry }),
  Schema.Struct({ type: Schema.Literal("dream_finished"), result: TessMindDreamResult }),
  Schema.Struct({ type: Schema.Literal("trait_changed"), trait: TessMindTrait }),
  Schema.Struct({ type: Schema.Literal("persona_changed"), persona: TessMindPersona }),
  Schema.Struct({ type: Schema.Literal("settings_changed"), revision: Schema.Int }),
]);
export type TessMindEvent = typeof TessMindEvent.Type;

/** Typed refusal codes every mind route uses. */
export const TessMindErrorCode = Schema.Literals([
  "not_found",
  "conflict",
  "invalid",
  "unavailable",
  "disabled",
]);
export type TessMindErrorCode = typeof TessMindErrorCode.Type;

export const TESS_MIND_ROLES_PATH = "/api/tess/mind/roles";
export const TESS_MIND_LOCAL_MODELS_PATH = "/api/tess/mind/local-models";
export const TESS_MIND_SCENE_DECISIONS_PATH = "/api/tess/mind/scene-decisions";
export const TESS_MIND_SCENE_THRESHOLDS_PATH = "/api/tess/mind/scene-decisions/thresholds";
export const TESS_MIND_SCENE_TOLERANCE_PATH = "/api/tess/mind/scene-decisions/tolerance";
export const TESS_MIND_REVIEWS_PATH = "/api/tess/mind/reviews";
export const TESS_MIND_REVIEW_DECISION_PATH = "/api/tess/mind/reviews/decide";
export const TESS_MIND_TRAITS_PATH = "/api/tess/mind/traits";
export const TESS_MIND_TRAIT_DECISION_PATH = "/api/tess/mind/traits/decide";
export const TESS_MIND_GRAPH_PATH = "/api/tess/mind/graph";
export const TESS_MIND_SKILLS_PATH = "/api/tess/mind/skills";
export const TESS_MIND_SKILL_RETIRE_PATH = "/api/tess/mind/skills/retire";
export const TESS_MIND_PERSONA_PATH = "/api/tess/mind/persona";
export const TESS_MIND_APPRAISE_PATH = "/api/tess/mind/persona/appraise";
export const TESS_MIND_EXPRESSIVENESS_PATH = "/api/tess/mind/persona/expressiveness";
export const TESS_MIND_VOICE_AFFECT_PATH = "/api/tess/mind/voice-affect";
export const TESS_MIND_SEARCH_PATH = "/api/tess/mind/search";
export const TESS_MIND_CONTEXT_PREVIEW_PATH = "/api/tess/mind/context-preview";
export const TESS_MIND_PREWARM_PATH = "/api/tess/mind/prewarm";
export const TESS_MIND_VOICE_BUDGET_PATH = "/api/tess/mind/voice-budget";
export const TESS_MIND_SETTINGS_PATH = "/api/tess/mind/settings";
export const TESS_MIND_DREAM_PATH = "/api/tess/mind/dream";
export const TESS_MIND_WEEKLY_PATH = "/api/tess/mind/weekly";
export const TESS_MIND_EVENTS_PATH = "/api/tess/mind/events";
export type TessMindRolesUpdateRequest = typeof TessMindRolesUpdateRequest.Type;
