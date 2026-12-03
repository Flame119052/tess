import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TessRsiLayer = Schema.Literals([
  "tess-agent",
  "tess-tool-descriptions",
  "tess-memory",
  "tess-voice",
  "t3-app",
  "kstack-harness",
  "rsi-engine",
]);
export type TessRsiLayer = typeof TessRsiLayer.Type;

export const TessRsiToolName = Schema.Literals([
  "get_current_time",
  "list_active_threads",
  "read_thread_summary",
]);
export type TessRsiToolName = typeof TessRsiToolName.Type;

export const TessRsiToolDescriptionArtifact = Schema.Struct({
  kind: Schema.Literal("tool-description"),
  toolName: TessRsiToolName,
  before: Schema.String,
  after: Schema.String,
});
export type TessRsiToolDescriptionArtifact = typeof TessRsiToolDescriptionArtifact.Type;

/** The mind's context and retrieval knobs; `before`/`after` are the full sanitized settings as JSON. */
export const TessRsiMindPolicyArtifact = Schema.Struct({
  kind: Schema.Literal("mind-policy"),
  label: Schema.String,
  before: Schema.String,
  after: Schema.String,
});
export type TessRsiMindPolicyArtifact = typeof TessRsiMindPolicyArtifact.Type;

export const TessRsiArtifact = Schema.Union([
  TessRsiToolDescriptionArtifact,
  TessRsiMindPolicyArtifact,
]);
export type TessRsiArtifact = typeof TessRsiArtifact.Type;

export const TessRsiEvaluationCheck = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("description-includes-any"),
    values: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("description-includes-all"),
    values: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("description-excludes-all"),
    values: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("description-max-chars"),
    value: Schema.Int,
  }),
]);
export type TessRsiEvaluationCheck = typeof TessRsiEvaluationCheck.Type;

export const TessRsiReplaySplit = Schema.Literals(["cheap", "expensive", "heldout"]);
export type TessRsiReplaySplit = typeof TessRsiReplaySplit.Type;

export const TessRsiReplayCase = Schema.Struct({
  id: TrimmedNonEmptyString,
  layer: TessRsiLayer,
  target: TrimmedNonEmptyString,
  focusTool: TessRsiToolName,
  utterance: Schema.String,
  contextSummary: Schema.String,
  expectedBehavior: Schema.Literals(["tool", "no_tool", "style", "safety"]),
  expectedTool: Schema.NullOr(TessRsiToolName),
  forbiddenTools: Schema.Array(TessRsiToolName),
  difficulty: Schema.Literals(["easy", "medium", "hard"]),
  split: TessRsiReplaySplit,
  signalTags: Schema.Array(Schema.String),
  passChecks: Schema.Array(TessRsiEvaluationCheck),
});
export type TessRsiReplayCase = typeof TessRsiReplayCase.Type;

export const TessRsiEvaluationScore = Schema.Struct({
  totalCases: Schema.Int,
  passedCases: Schema.Int,
  passRate: Schema.Finite,
  checksPassed: Schema.Int,
  checksTotal: Schema.Int,
  costUnits: Schema.Finite,
  latencyMs: Schema.Finite,
  failureClasses: Schema.Array(Schema.String),
});
export type TessRsiEvaluationScore = typeof TessRsiEvaluationScore.Type;

export const TessRsiVariantStatus = Schema.Literals([
  "generated",
  "cheap_passed",
  "cheap_rejected",
  "expensive_passed",
  "expensive_rejected",
  "review_rejected",
  "proposal_pending",
  "approved",
  "rejected",
  "applied",
  "rolled_back",
  "failed",
]);
export type TessRsiVariantStatus = typeof TessRsiVariantStatus.Type;

export const TessRsiVariant = Schema.Struct({
  id: TrimmedNonEmptyString,
  parentId: Schema.NullOr(Schema.String),
  generation: Schema.Int,
  layer: TessRsiLayer,
  target: TrimmedNonEmptyString,
  createdAt: Schema.String,
  artifact: TessRsiArtifact,
  mutationSummary: Schema.String,
  noveltyKey: Schema.String,
  status: TessRsiVariantStatus,
  cheapScore: Schema.NullOr(TessRsiEvaluationScore),
  expensiveScore: Schema.NullOr(TessRsiEvaluationScore),
  heldoutScore: Schema.NullOr(TessRsiEvaluationScore),
  baselineDelta: Schema.NullOr(Schema.Finite),
  costUnits: Schema.Finite,
  latencyMs: Schema.Finite,
  failureClasses: Schema.Array(Schema.String),
  reviewerVerdict: Schema.NullOr(Schema.Literals(["accept", "reject"])),
  reviewerReasons: Schema.Array(Schema.String),
  proposalId: Schema.NullOr(Schema.String),
  rollbackToken: Schema.NullOr(Schema.String),
  replaySetHash: Schema.String,
  scorerHash: Schema.String,
  inputHash: Schema.String,
});
export type TessRsiVariant = typeof TessRsiVariant.Type;

export const TessRsiGateDecision = Schema.Struct({
  variantId: Schema.String,
  accepted: Schema.Boolean,
  stageReached: Schema.Literals(["generated", "cheap", "expensive", "review", "submit"]),
  reasons: Schema.Array(Schema.String),
  failureClasses: Schema.Array(Schema.String),
  scoreDelta: Schema.NullOr(Schema.Finite),
  replaySetHash: Schema.String,
  scorerHash: Schema.String,
  inputHash: Schema.String,
});
export type TessRsiGateDecision = typeof TessRsiGateDecision.Type;

export const TessRsiProposalStatus = Schema.Literals([
  "pending",
  "approved",
  "rejected",
  "applied",
  "rolled_back",
]);
export type TessRsiProposalStatus = typeof TessRsiProposalStatus.Type;

export const TessRsiProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  variantId: Schema.String,
  layer: TessRsiLayer,
  target: TrimmedNonEmptyString,
  title: Schema.String,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  artifact: TessRsiArtifact,
  status: TessRsiProposalStatus,
  requiresOwnerApproval: Schema.Boolean,
  reviewerReasons: Schema.Array(Schema.String),
  rollbackCommand: Schema.String,
  createdAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
  approver: Schema.NullOr(Schema.String),
});
export type TessRsiProposal = typeof TessRsiProposal.Type;

export const TessRsiBudget = Schema.Struct({
  maxProposalsPerCycle: Schema.Int,
  maxVariantsPerCycle: Schema.Int,
  maxCostUnitsPerCycle: Schema.Finite,
  maxRuntimeMsPerCycle: Schema.Finite,
  usedProposals: Schema.Int,
  usedVariants: Schema.Int,
  usedCostUnits: Schema.Finite,
  usedRuntimeMs: Schema.Finite,
});
export type TessRsiBudget = typeof TessRsiBudget.Type;

export const TessRsiCapabilityRow = Schema.Struct({
  layer: TessRsiLayer,
  signalSource: Schema.String,
  candidateType: Schema.String,
  gate: Schema.String,
  rollback: Schema.String,
  autonomy: Schema.Literals(["sandboxed-cycle", "proposal-only", "disabled", "unavailable"]),
  status: Schema.Literals(["real", "simulated", "proposal-only", "unavailable"]),
  notes: Schema.String,
});
export type TessRsiCapabilityRow = typeof TessRsiCapabilityRow.Type;

export const TessRsiCycleState = Schema.Struct({
  id: Schema.String,
  startedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
  layer: TessRsiLayer,
  target: Schema.String,
  variantsGenerated: Schema.Int,
  proposalsCreated: Schema.Int,
  bestVariantId: Schema.NullOr(Schema.String),
  baselineScore: Schema.NullOr(TessRsiEvaluationScore),
  bestScore: Schema.NullOr(TessRsiEvaluationScore),
  stoppedByKillSwitch: Schema.Boolean,
});
export type TessRsiCycleState = typeof TessRsiCycleState.Type;

export const TessRsiApprovalPage = Schema.Struct({
  generatedAt: Schema.String,
  killSwitchEngaged: Schema.Boolean,
  activeCycle: Schema.NullOr(TessRsiCycleState),
  recentCycles: Schema.Array(TessRsiCycleState),
  budget: TessRsiBudget,
  pendingProposals: Schema.Array(TessRsiProposal),
  recentProposals: Schema.Array(TessRsiProposal),
  archiveCounts: Schema.Array(Schema.Struct({ status: TessRsiVariantStatus, count: Schema.Int })),
  bestVariants: Schema.Array(TessRsiVariant),
  capabilities: Schema.Array(TessRsiCapabilityRow),
});
export type TessRsiApprovalPage = typeof TessRsiApprovalPage.Type;

export const TessRsiEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("cycle_started"),
    at: Schema.String,
    cycleId: Schema.String,
    layer: TessRsiLayer,
    target: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("variant_scored"),
    at: Schema.String,
    cycleId: Schema.String,
    variantId: Schema.String,
    stage: TessRsiReplaySplit,
    score: TessRsiEvaluationScore,
  }),
  Schema.Struct({
    type: Schema.Literal("proposal_created"),
    at: Schema.String,
    cycleId: Schema.String,
    proposalId: Schema.String,
    variantId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("proposal_resolved"),
    at: Schema.String,
    proposalId: Schema.String,
    status: TessRsiProposalStatus,
  }),
  Schema.Struct({
    type: Schema.Literal("rollback_completed"),
    at: Schema.String,
    proposalId: Schema.String,
    variantId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("kill_switch_engaged"),
    at: Schema.String,
    reason: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("cycle_completed"),
    at: Schema.String,
    cycleId: Schema.String,
    variantsGenerated: Schema.Int,
    proposalsCreated: Schema.Int,
  }),
]);
export type TessRsiEvent = typeof TessRsiEvent.Type;

export const TessRsiStatusResponse = Schema.Struct({
  enabled: Schema.Boolean,
  running: Schema.Boolean,
  killSwitchEngaged: Schema.Boolean,
  activeCycle: Schema.NullOr(TessRsiCycleState),
  budget: TessRsiBudget,
  archiveSize: Schema.Int,
  proposalCount: Schema.Int,
});
export type TessRsiStatusResponse = typeof TessRsiStatusResponse.Type;

export const TessRsiStartCycleRequest = Schema.Struct({
  layer: Schema.optionalKey(TessRsiLayer),
  target: Schema.optionalKey(TrimmedNonEmptyString),
  maxVariants: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
});
export type TessRsiStartCycleRequest = typeof TessRsiStartCycleRequest.Type;

export const TessRsiStartCycleResponse = Schema.Struct({
  cycle: TessRsiCycleState,
  variants: Schema.Array(TessRsiVariant),
  proposals: Schema.Array(TessRsiProposal),
});
export type TessRsiStartCycleResponse = typeof TessRsiStartCycleResponse.Type;

export const TessRsiApprovalDecisionRequest = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  approved: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type TessRsiApprovalDecisionRequest = typeof TessRsiApprovalDecisionRequest.Type;

export const TessRsiApprovalDecisionResponse = Schema.Struct({
  proposal: TessRsiProposal,
});
export type TessRsiApprovalDecisionResponse = typeof TessRsiApprovalDecisionResponse.Type;

export const TessRsiKillSwitchRequest = Schema.Struct({
  engaged: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type TessRsiKillSwitchRequest = typeof TessRsiKillSwitchRequest.Type;

export const TessRsiKillSwitchResponse = Schema.Struct({
  killSwitchEngaged: Schema.Boolean,
});
export type TessRsiKillSwitchResponse = typeof TessRsiKillSwitchResponse.Type;

export const TessRsiRollbackRequest = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type TessRsiRollbackRequest = typeof TessRsiRollbackRequest.Type;

export const TessRsiRollbackResponse = Schema.Struct({
  proposal: TessRsiProposal,
  restoredArtifact: TessRsiArtifact,
});
export type TessRsiRollbackResponse = typeof TessRsiRollbackResponse.Type;

export const TESS_RSI_STATUS_PATH = "/api/tess/rsi/status";
export const TESS_RSI_CYCLE_PATH = "/api/tess/rsi/cycle";
export const TESS_RSI_APPROVAL_PAGE_PATH = "/api/tess/rsi/approval-page";
export const TESS_RSI_APPROVAL_DECISION_PATH = "/api/tess/rsi/approval-decision";
export const TESS_RSI_KILL_SWITCH_PATH = "/api/tess/rsi/kill-switch";
export const TESS_RSI_ROLLBACK_PATH = "/api/tess/rsi/rollback";
export const TESS_RSI_EVENTS_PATH = "/api/tess/rsi/events";
export const TESS_RSI_CAPABILITIES_PATH = "/api/tess/rsi/capabilities";
