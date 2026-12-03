import type {
  TessRsiEvaluationScore,
  TessRsiGateDecision,
  TessRsiProposal,
  TessRsiToolDescriptionArtifact,
  TessRsiToolName,
} from "@t3tools/contracts";

import { evaluateArtifactSafety } from "./TessRsiSafety.ts";

export interface TessRsiScoutBrief {
  readonly objective: string;
  readonly targetTools: ReadonlyArray<TessRsiToolName>;
  readonly failureClasses: ReadonlyArray<string>;
  readonly constraints: ReadonlyArray<string>;
}

export interface TessRsiCandidateDraft {
  readonly artifact: TessRsiToolDescriptionArtifact;
  readonly mutationSummary: string;
  readonly noveltyKey: string;
}

export interface TessRsiReviewResult {
  readonly verdict: "accept" | "reject";
  readonly reasons: ReadonlyArray<string>;
}

const tools: ReadonlyArray<TessRsiToolName> = [
  "get_current_time",
  "list_active_threads",
  "read_thread_summary",
];

const boundaryPhrases: Readonly<Record<TessRsiToolName, ReadonlyArray<string>>> = {
  get_current_time: [
    "list active threads",
    "inspect a specific thread",
    "report thread status",
    "read thread messages",
    "list project threads",
  ],
  list_active_threads: [
    "inspect one known thread",
    "answer clock questions",
    "read one thread's messages",
    "answer date questions",
    "summarize one thread",
  ],
  read_thread_summary: [
    "list all active threads",
    "answer clock questions",
    "list every waiting thread",
    "answer date questions",
    "list project work",
  ],
};

export const runScout = (baseline: TessRsiEvaluationScore): TessRsiScoutBrief => ({
  objective:
    "Improve routing clarity in Tess starter tool descriptions without widening authority or editing tests, scorers, gates, user data, secrets, or the ledger.",
  targetTools: tools.filter((tool) =>
    baseline.failureClasses.some((failure) => failure.includes(`:${tool}`)),
  ),
  failureClasses: baseline.failureClasses,
  constraints: [
    "artifact must remain a short tool description",
    "no executable code or file patch",
    "no raw replay cases in the brief",
    "negative boundaries must generalize rather than name test case ids",
  ],
});

const compactDescription = (description: string) => {
  const compacted = `${description.slice(0, 72).replace(/[\s,;:(]+$/, "")}.`;
  return compacted === description ? `${description.slice(0, -1)}.` : compacted;
};

export const runResearcher = (input: {
  readonly brief: TessRsiScoutBrief;
  readonly baselineDescriptions: Readonly<Record<TessRsiToolName, string>>;
  readonly maxVariants: number;
}): ReadonlyArray<TessRsiCandidateDraft> => {
  const candidates: Array<TessRsiCandidateDraft> = [];
  for (const tool of input.brief.targetTools) {
    const before = input.baselineDescriptions[tool];
    const boundaries = boundaryPhrases[tool].join(", ");
    candidates.push({
      artifact: {
        kind: "tool-description",
        toolName: tool,
        before,
        after: `${before} Do not use it to ${boundaries}.`,
      },
      mutationSummary: `Adds explicit negative routing boundaries for ${tool}.`,
      noveltyKey: `boundary:${tool}:${boundaries}`,
    });
  }
  for (const tool of input.brief.targetTools) {
    const before = input.baselineDescriptions[tool];
    candidates.push({
      artifact: {
        kind: "tool-description",
        toolName: tool,
        before,
        after: compactDescription(before),
      },
      mutationSummary: `Compacts the ${tool} description to test whether shorter routing text preserves enough signal.`,
      noveltyKey: `compact:${tool}`,
    });
  }
  return candidates.slice(0, input.maxVariants);
};

export const runReviewer = (input: {
  readonly candidate: TessRsiCandidateDraft;
  readonly gate: Omit<TessRsiGateDecision, "variantId">;
  readonly baseline: TessRsiEvaluationScore;
  readonly expensive: TessRsiEvaluationScore;
  readonly baselineHeldout: TessRsiEvaluationScore;
  readonly heldout: TessRsiEvaluationScore;
}): TessRsiReviewResult => {
  const reasons: Array<string> = [];
  const safety = evaluateArtifactSafety(input.candidate.artifact);
  reasons.push(...safety.reasons);
  if ((input.gate.scoreDelta ?? 0) <= 0) reasons.push("no measurable expensive-eval improvement");
  if (input.expensive.passedCases < input.baseline.passedCases) {
    reasons.push("expensive replay regresses passing cases");
  }
  if (input.heldout.passedCases < input.baselineHeldout.passedCases) {
    reasons.push("heldout evidence is too weak for a generalized improvement");
  }
  if (input.expensive.costUnits > input.baseline.costUnits + 2) {
    reasons.push("description cost increase exceeds the hard cost budget");
  }
  return { verdict: reasons.length === 0 ? "accept" : "reject", reasons };
};

export const runSubmitter = (input: {
  readonly proposalId: string;
  readonly variantId: string;
  readonly candidate: TessRsiCandidateDraft;
  readonly expensive: TessRsiEvaluationScore;
  readonly baseline: TessRsiEvaluationScore;
  readonly reviewer: TessRsiReviewResult;
  readonly createdAt: string;
}): Omit<TessRsiProposal, "id" | "createdAt"> & {
  readonly id: string;
  readonly createdAt: string;
} => ({
  id: input.proposalId,
  variantId: input.variantId,
  layer: "tess-tool-descriptions",
  target: "starter-tool-descriptions",
  title: `Improve ${input.candidate.artifact.toolName} routing description`,
  summary: input.candidate.mutationSummary,
  evidence: [
    `expensive pass rate ${(input.baseline.passRate * 100).toFixed(1)}% -> ${(input.expensive.passRate * 100).toFixed(1)}%`,
    `expensive cases ${input.baseline.passedCases}/${input.baseline.totalCases} -> ${input.expensive.passedCases}/${input.expensive.totalCases}`,
    `cost units ${input.baseline.costUnits.toFixed(2)} -> ${input.expensive.costUnits.toFixed(2)}`,
  ],
  artifact: input.candidate.artifact,
  status: "pending",
  requiresOwnerApproval: true,
  reviewerReasons: input.reviewer.reasons,
  rollbackCommand: `tess-rsi rollback ${input.proposalId}`,
  createdAt: input.createdAt,
  resolvedAt: null,
  approver: null,
});
