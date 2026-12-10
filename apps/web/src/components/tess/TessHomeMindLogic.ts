import type {
  TessDreamControlState,
  TessDreamJournal,
  TessDreamSummary,
  TessRsiProposal,
  TessRsiProposalStatus,
  TessSessionState,
} from "@t3tools/contracts";

/** What Tess is doing in this session, in plain terms the Home card can say out loud. */
export type TessHomeSessionActivity =
  | { readonly kind: "working" }
  | { readonly kind: "waiting-for-approval"; readonly count: number }
  | { readonly kind: "wrapping-up" }
  | { readonly kind: "in-session"; readonly messages: number }
  | { readonly kind: "ready" }
  | { readonly kind: "not-set-up" };

export type TessHomeSessionSnapshot = {
  readonly waitingApprovals: number;
  readonly working: boolean;
  readonly sessionState: TessSessionState;
  readonly messages: number;
  readonly ready: boolean;
};

export function sessionActivity(snapshot: TessHomeSessionSnapshot): TessHomeSessionActivity {
  if (snapshot.waitingApprovals > 0) {
    return { kind: "waiting-for-approval", count: snapshot.waitingApprovals };
  }
  if (snapshot.working) return { kind: "working" };
  if (snapshot.sessionState === "awaiting_end_decision") return { kind: "wrapping-up" };
  if (snapshot.sessionState === "active") {
    return { kind: "in-session", messages: snapshot.messages };
  }
  if (snapshot.ready) return { kind: "ready" };
  return { kind: "not-set-up" };
}

/**
 * When the next dream can start. There is no stored "next dream" time: a dream runs while
 * Tess is away and idle, and never more often than the interval since the last one started.
 */
export type TessHomeNextDream =
  | { readonly kind: "off" }
  | { readonly kind: "running" }
  | { readonly kind: "after"; readonly at: number }
  | { readonly kind: "while-away" };

export function nextDream(
  control: Pick<TessDreamControlState, "settings" | "status" | "lastStarted">,
  now: number,
): TessHomeNextDream {
  if (!control.settings.enabled) return { kind: "off" };
  if (control.status === "running") return { kind: "running" };
  if (control.lastStarted !== null) {
    const at = control.lastStarted + control.settings.intervalMs;
    if (at > now) return { kind: "after", at };
  }
  return { kind: "while-away" };
}

export function latestDream(dreams: ReadonlyArray<TessDreamSummary>): TessDreamSummary | null {
  let latest: TessDreamSummary | null = null;
  for (const dream of dreams) {
    if (latest === null || dream.created > latest.created) latest = dream;
  }
  return latest;
}

export type TessHomeDreamSummary = {
  readonly total: number;
  readonly kept: number;
  readonly turnedDown: number;
  readonly waiting: number;
  readonly undone: number;
  /** One plain line from the dream itself, or null when it changed nothing. */
  readonly headline: string | null;
};

const oneLine = (text: string): string => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 140 ? `${collapsed.slice(0, 139).trimEnd()}…` : collapsed;
};

export function summarizeDream(journal: TessDreamJournal): TessHomeDreamSummary {
  let kept = 0;
  let turnedDown = 0;
  let waiting = 0;
  let undone = 0;
  for (const change of journal.changes) {
    if (change.status === "accepted") kept += 1;
    else if (change.status === "rejected") turnedDown += 1;
    else if (change.status === "rolled_back") undone += 1;
    else waiting += 1;
  }
  const headlineChange =
    journal.changes.find((change) => change.status === "pending") ??
    journal.changes.find((change) => change.status === "accepted") ??
    journal.changes[0];
  return {
    total: journal.changes.length,
    kept,
    turnedDown,
    waiting,
    undone,
    headline: headlineChange === undefined ? null : oneLine(headlineChange.text) || null,
  };
}

/** The ways a proposal can still move, from the state the server keeps it in. */
export type TessHomeProposalAction = "approve" | "turn-down" | "undo";

export function proposalActions(
  status: TessRsiProposalStatus,
): ReadonlyArray<TessHomeProposalAction> {
  switch (status) {
    case "pending":
      return ["approve", "turn-down"];
    case "applied":
      return ["undo"];
    default:
      return [];
  }
}

/** Pending first, then changes in use (still undoable), then the rest; no repeats, at most five. */
export function visibleProposals(page: {
  readonly pendingProposals: ReadonlyArray<TessRsiProposal>;
  readonly recentProposals: ReadonlyArray<TessRsiProposal>;
}): ReadonlyArray<TessRsiProposal> {
  const seen = new Set<string>();
  const ordered: Array<TessRsiProposal> = [];
  const offer = (proposal: TessRsiProposal) => {
    if (seen.has(proposal.id)) return;
    seen.add(proposal.id);
    ordered.push(proposal);
  };
  for (const proposal of page.pendingProposals) offer(proposal);
  for (const proposal of page.recentProposals) {
    if (proposal.status === "applied") offer(proposal);
  }
  for (const proposal of page.recentProposals) offer(proposal);
  return ordered.slice(0, 5);
}
