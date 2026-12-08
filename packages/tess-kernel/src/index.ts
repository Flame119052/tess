export { TessDatabase } from "./storage/TessDatabase.ts";
export {
  captureTessDatabaseSnapshot,
  restoreTessDatabaseSnapshot,
  tessDatabaseSchemaVersion,
  type TessKernelDatabaseSnapshot,
} from "./storage/TessDatabaseSnapshot.ts";
export { HashChainLedger } from "./ledger/HashChainLedger.ts";
export {
  MemoryStore,
  type RememberInput,
  type ForgetSelector,
  type MemorySubject,
} from "./memory/MemoryStore.ts";
export { PersonalMemoryStore } from "./memory/PersonalMemoryStore.ts";
export { DreamJournal, type DreamProposal, type DreamOperation } from "./dream/DreamJournal.ts";
export {
  planDream,
  type DreamPlannerAlias,
  type DreamPlannerMemory,
} from "./dream/DreamPlanner.ts";
export {
  DREAM_MODEL_SYSTEM_PROMPT,
  dreamModelUserPrompt,
  parseDreamModelProposals,
} from "./dream/DreamModelPlanner.ts";
export { DreamControl, type DreamSettings } from "./dream/DreamControl.ts";
export { redact, containsSecretLike } from "./memory/redact.ts";
export { GenomeStore, createOwnerCapability, type Genome } from "./genome/GenomeStore.ts";
export {
  ProfileStore,
  type OwnerProfile,
  type StoredOwnerProfile,
} from "./profile/ProfileStore.ts";
export {
  ContextAssembler,
  budgetContextSources,
  renderIdentityFiles,
  rollingHistory,
  type ContextSource,
} from "./context/ContextAssembler.ts";
export { fleetDigest, fileOverlaps, type FleetEntry } from "./fleet/FleetDigest.ts";
export {
  loadWordPieceVocab,
  normalizeBert,
  preTokenizeBert,
  wordPieceIds,
  type WordPieceVocab,
} from "./retrieval/WordPiece.ts";
export { ensureMindSchema } from "./mind/schema.ts";
export { assistantMemoryChunks, splitAssistantMemory } from "./mind/AssistantMemory.ts";
export {
  MindEventLog,
  MIND_EVENT_KINDS,
  type MindEvent,
  type MindEventKind,
  type MindProvenance,
} from "./mind/EventLog.ts";
export {
  MindReviewJournal,
  MindReviewConflict,
  type MindReviewEntry,
  type MindReviewSystem,
  type MindReviewStatus,
  type MindReviewDecision,
  type MindReviewHandler,
} from "./mind/ReviewJournal.ts";
export {
  KnowledgeGraph,
  ENTITY_KINDS,
  type EntityKind,
  type GraphEntity,
  type GraphFact,
  type ResolveResult,
} from "./mind/KnowledgeGraph.ts";
export { SkillLibrary, SKILL_ACTIVATION_SUCCESSES, type Skill } from "./mind/SkillLibrary.ts";
export {
  OwnerModel,
  TRAIT_FACETS,
  type RelevantPreference,
  type Trait,
  type TraitFacet,
} from "./mind/OwnerModel.ts";
export { annotateRelativeDates, queryTimeWindow, type TimeWindow } from "./mind/TimeExpressions.ts";
export {
  extractPreferences,
  extractSemanticPreferences,
  semanticPreferenceCandidates,
  SEMANTIC_PREFERENCE_PROTOTYPES,
  preferenceRelevance,
  PREFERENCE_FACETS,
  PREFERENCE_SCOPE_NAMES,
  PREFERENCE_SCOPES,
  scopesByWords,
  scopesFor,
  scopesOf,
  type PreferenceKind,
  type SemanticPreferenceMatch,
  type SemanticPreferencePrototypes,
  type StatedPreference,
} from "./mind/Preferences.ts";
export {
  MoodBaseline,
  MIN_BASELINE_SAMPLES,
  type MoodReading,
  type VoiceAffectInput,
} from "./mind/MoodBaseline.ts";
export {
  Persona,
  APPRAISAL_EVENTS,
  TESS_EMOTIONS,
  TESS_CHARACTER,
  type AppraisalEvent,
  type TessEmotion,
  type PersonaReading,
} from "./mind/Persona.ts";
export {
  HybridRetriever,
  DEFAULT_RETRIEVAL_SETTINGS,
  sanitizeRetrievalSettings,
  type RetrievalMode,
  type RetrievalSettings,
  type RetrievedMemory,
} from "./mind/HybridRetriever.ts";
export {
  planContext,
  sanitizeContextPolicy,
  containment,
  slotLabel,
  contentWords,
  snippet,
  memoryCandidates,
  preferenceCandidates,
  CONTEXT_SLOTS,
  DEFAULT_CONTEXT_POLICY,
  type ContextSlot,
  type ContextCandidate,
  type ContextDecision,
  type ContextPlan,
  type ContextPolicyKnobs,
  type SlotKnobs,
} from "./mind/ContextPolicy.ts";
export {
  TESS_RUNTIME_INSTRUCTIONS,
  TESS_RUNTIME_INJECTION_TABLE,
  buildTessRuntimeInstructions,
  type RuntimeInjectionSlotSpec,
} from "./context/RuntimeInstructions.ts";
export {
  HttpVoiceEraseTransport,
  NoopVoiceEraseTransport,
  type VoiceEraseCall,
  type VoiceEraseTransport,
} from "./mind/VoiceErase.ts";
export {
  DEFAULT_SCENE_THRESHOLDS,
  SCENE_STATES,
  SceneDecisionStats,
  type SceneDecisionDreamConsolidation,
  type SceneDecisionEvent,
  type SceneDecisionSceneStats,
  type SceneDecisionStatsState,
  type SceneReaction,
  type SceneReactionCounts,
  type SceneState,
  type SceneThresholds,
  type SpeakDecision,
} from "./mind/SceneDecisionStats.ts";
export {
  DEFAULT_LEARNING_CLIP_ROWS,
  LearningClips,
  type LearningClip,
  type LearningClipKind,
} from "./mind/LearningClips.ts";
export {
  callEvalCandidate,
  compareCallEval,
  type CallEvalScore,
  type CallEvalVerdict,
} from "./mind/CallEval.ts";
export {
  ProactivityMeter,
  timeOfDayBucket,
  type ContextProactivityBucket,
  type ProactivityDecision,
  type ProactivityDreamConsolidation,
  type ProactivityFeedbackEvent,
  type ProactivityMeterState,
  type ProactivityOutcome,
  type ProactivitySceneState,
  type TimeOfDayBucket,
  type TopicProactivityState,
} from "./mind/ProactivityMeter.ts";
export {
  LEGACY_TESS_INSTRUCTIONS,
  TESS_RUNTIME_PROTOTYPE_CONTEXT_POLICY,
  createRuntimeProbeState,
  assembleRuntimeProbe,
  stateForProbeTurn,
  applyProbeMemoryCommand,
  evaluateJarvisPrototype,
  countJarvisPasses,
  RUNTIME_PROBE_TURNS,
  runtimeProbeNow,
  type RuntimeProbeAssembly,
  type RuntimeProbeMemory,
  type RuntimeProbeMode,
  type RuntimeProbeNotification,
  type RuntimeProbeState,
  type RuntimeProbeTurn,
  type RuntimeProbeVariant,
} from "./context/RuntimeInstructions.prototype.ts";
export {
  DreamApplier,
  DREAM_V2_SYSTEM_PROMPT,
  dreamV2Prompt,
  parseDreamV2,
  type DreamOp,
  type DreamSourceMemory,
} from "./mind/DreamV2.ts";
export {
  createMindStores,
  type MindErasure,
  type MindErasureResult,
  type MindStores,
} from "./mind/MindStores.ts";
export { classifyTurn, type TurnSignals } from "./mind/Signals.ts";
export {
  resolveQuery,
  expandQueryLexicon,
  selectMemories,
  selectionForMode,
  selectionForSlot,
  sanitizeSelectionSettings,
  startDeadline,
  deadlineFor,
  InjectionJournal,
  SpeculativeRetrieval,
  DEFAULT_SELECTION_SETTINGS,
  type DropReason,
  type InjectionSignal,
  type ResolvedQuery,
  type RetrievalDeadline,
  type SelectedMemory,
  type SelectionCandidate,
  type SelectionResult,
  type SelectionSettings,
  type SpeculativeMatch,
} from "./mind/AdaptiveRetrieval.ts";
export {
  policyProbeSet,
  splitProbeIds,
  policyNeighbors,
  scorePolicyProbe,
  summarizePolicy,
  policyVerdict,
  policySettingsJson,
  MIN_GATE_PROBES,
  type PolicyProbe,
  type PolicySettings,
  type PolicyVariant,
  type PolicyScore,
  type RetrievalCache,
} from "./mind/PolicyTuner.ts";
export {
  TessHome,
  TessHomeRefusal,
  TRACKED_DIRS,
  guardContent,
  hashToken,
  type GuardContext,
  type HomeFile,
  type TessHomeCommit,
  type TessScratchFolder,
  type TessTidyAction,
} from "./home/TessHome.ts";
