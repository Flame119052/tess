import type { Genome } from "../genome/GenomeStore.ts";
import { sha256 } from "../ledger/HashChainLedger.ts";
import { fit } from "./budget.ts";

const defaultCaps = { voice: 350, chat: 1500, briefing: 2500 } as const;
type Mode = keyof typeof defaultCaps;
const rules =
  "Voice: one short spoken answer. Chat: answer directly. Morning briefing: summarize changes and decisions.";
function publicIdentity({ constitution, dials }: Pick<Genome, "constitution" | "dials">) {
  const { warmth, directness, dryWit, brevity, voiceMode } = dials;
  return [
    constitution,
    JSON.stringify({ warmth, directness, dryWit, brevity, voiceMode }),
    rules,
  ].join("\n\n");
}
export function renderIdentityFiles(identity: Pick<Genome, "constitution" | "dials">) {
  const text = publicIdentity(identity);
  return { "AGENTS.md": text, "CLAUDE.md": text, "GEMINI.md": text };
}

interface Session {
  genome: Genome;
  genomeGeneration: string;
  retentionOk: boolean;
  project: string;
  ownerProfile: string;
  projectSummary: string;
  openProposals: number;
  vendorPrompt?: string;
  instructions?: string;
  toolDefinitions?: string;
  /** Overrides the derived private block. Pass an empty string for context-only probes. */
  privateBlock?: string;
  /** Prototype and eval harnesses may tune caps without copying the assembler. */
  caps?: Partial<Record<Mode, number>>;
}
interface Turn {
  mode: Mode;
  retentionOk: boolean;
  heard?: { tone: string; sarcasm: number; confidence: number };
  /** Best first; use the session project's hybrid recall results. */
  memories?: readonly { text: string }[];
  projects?: readonly string[];
  threads?: readonly string[];
  fleetDelta?: string;
  /** The latest local utterances, compacted before this turn is sent to the model. */
  recentTranscript?: string;
  /** Ordered by priority and limited per source before the mode cap is applied. */
  sources?: readonly ContextSource[];
}

export interface ContextSource {
  readonly name: string;
  readonly text: string;
  readonly priority: number;
  readonly budget: number;
}

const byteLength = (text: string) => Buffer.byteLength(text);

export function budgetContextSources(
  sources: readonly ContextSource[],
  totalBytes: number,
): { readonly text: string; readonly usedBytes: number } {
  const ordered = sources
    .map((source, index) => ({ source, index }))
    .filter(({ source }) => source.text.trim().length > 0 && source.budget > 0)
    .toSorted((a, b) => b.source.priority - a.source.priority || a.index - b.index);
  const lines: string[] = [];
  let used = 0;
  for (const { source } of ordered) {
    const separatorBytes = lines.length > 0 ? 1 : 0;
    const remaining = totalBytes - used - separatorBytes;
    if (remaining <= 0) break;
    const allotted = Math.min(source.budget, remaining);
    const label = `${source.name}: `;
    const body = fit(
      source.text.replace(/\s+/g, " ").trim(),
      Math.max(0, allotted - byteLength(label)),
    );
    if (!body) continue;
    const line = `${label}${body}`;
    lines.push(line);
    used += separatorBytes + byteLength(line);
  }
  return { text: lines.join("\n"), usedBytes: used };
}

export function rollingHistory<T extends { text: string }>(
  history: readonly T[],
  window: number,
  generationChanged: boolean,
) {
  const threshold = Math.floor(window * 0.7);
  let used = 0;
  let start = history.length;
  while (start > 0) {
    const entry = history[start - 1];
    if (!entry) break;
    used += Buffer.byteLength(entry.text);
    if (used >= threshold) break;
    start--;
  }
  return {
    freshContext: generationChanged || start > 0,
    history: generationChanged ? [] : history.slice(start),
  };
}

export class ContextAssembler {
  readonly prefix: string;
  readonly prefixHash: string;
  readonly #private: string | undefined;
  readonly #caps: Record<Mode, number>;
  readonly genomeGeneration: string;
  constructor(session: Session) {
    this.genomeGeneration = session.genomeGeneration;
    this.#caps = { ...defaultCaps, ...session.caps };
    this.prefix = [
      session.vendorPrompt,
      session.instructions,
      publicIdentity(session.genome),
      session.toolDefinitions,
    ]
      .filter(Boolean)
      .join("\n\n");
    this.prefixHash = sha256(this.prefix);
    if (session.retentionOk === true) {
      if (session.privateBlock !== undefined) {
        this.#private = session.privateBlock.trim().length > 0 ? session.privateBlock : undefined;
      } else {
        const preferences = session.genome.preferences.filter(
          (p) => p.scope === "global" || p.scope === session.project,
        );
        this.#private = fit(
          [
            `Open proposals: ${session.openProposals}`,
            session.ownerProfile,
            ...preferences.map((p) => `${p.key}: ${p.value}`),
            session.projectSummary,
          ].join("\n"),
          800,
        );
      }
    }
  }

  assemble(turn: Turn) {
    const privateAllowed = this.#private !== undefined && turn.retentionOk === true;
    const tail = [`Mode: ${turn.mode}`];
    if (turn.heard) {
      const { tone, sarcasm, confidence } = turn.heard;
      const number = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
      const name = fit(tone.replace(/[^\p{L}\p{N} _-]/gu, ""), 36);
      tail.push(
        `<heard tone="${name}" sarcasm="${number(sarcasm)}" confidence="${number(confidence)}"/>`,
      );
    }
    if (privateAllowed) {
      const lineCap = turn.mode === "voice" ? 96 : 220;
      for (const project of turn.projects?.slice(0, 2) ?? [])
        tail.push(`Project: ${fit(project, lineCap)}`);
      for (const thread of turn.threads?.slice(0, 3) ?? [])
        tail.push(`Thread: ${fit(thread, lineCap)}`);
      for (const m of turn.memories?.slice(0, 4) ?? [])
        tail.push(`Memory: ${fit(m.text, lineCap)}`);
      if (turn.fleetDelta) tail.push(`Fleet: ${fit(turn.fleetDelta, lineCap)}`);
    }
    if (turn.recentTranscript)
      tail.push(
        `Recent: ${fit(turn.recentTranscript.replace(/\s+/g, " "), turn.mode === "voice" ? 120 : 300)}`,
      );
    if (turn.sources !== undefined) {
      const base = tail.join("\n");
      const remaining = Math.max(0, this.#caps[turn.mode] - byteLength(base) - 1);
      const budgeted = budgetContextSources(turn.sources, remaining);
      if (budgeted.text) tail.push(budgeted.text);
    }
    return {
      prefix: this.prefix,
      prefixHash: this.prefixHash,
      ...(privateAllowed ? { privateBlock: this.#private } : {}),
      tail: fit(tail.join("\n"), this.#caps[turn.mode]),
    };
  }
}
