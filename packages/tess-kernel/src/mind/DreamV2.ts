// oxlint-disable effecttsgo/global-date -- Formats persisted memory timestamps without reading the clock.
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { contentWords } from "./ContextPolicy.ts";
import { ENTITY_KINDS, type EntityKind, type KnowledgeGraph } from "./KnowledgeGraph.ts";
import { TRAIT_FACETS, type OwnerModel, type TraitFacet } from "./OwnerModel.ts";
import type {
  ProactivityDreamConsolidation,
  ProactivityFeedbackEvent,
  ProactivityMeter,
} from "./ProactivityMeter.ts";
import type { MindReviewEntry, MindReviewJournal } from "./ReviewJournal.ts";
import type { LearningClips } from "./LearningClips.ts";
import type { SceneDecisionDreamConsolidation, SceneDecisionStats } from "./SceneDecisionStats.ts";
import type { SkillLibrary } from "./SkillLibrary.ts";
import { ensureMindSchema } from "./schema.ts";

export interface DreamSourceMemory {
  readonly id: string;
  readonly text: string;
  readonly at: number;
  readonly layer: string;
}

export type DreamOp =
  | {
      readonly op: "entity";
      readonly kind: EntityKind;
      readonly name: string;
      readonly aliases: readonly string[];
      readonly summary: string;
      readonly sources: readonly string[];
    }
  | {
      readonly op: "fact";
      readonly src: string;
      readonly rel: string;
      readonly dst: string;
      readonly fact: string;
      readonly validFrom: number | null;
      readonly exclusive: boolean;
      readonly sources: readonly string[];
    }
  | {
      readonly op: "supersede";
      readonly old: string;
      readonly current: string;
      readonly reason: string;
    }
  | {
      readonly op: "skill";
      readonly name: string;
      readonly trigger: string;
      readonly steps: readonly string[];
      readonly outcome: "success" | "failure";
      readonly note: string;
      readonly sources: readonly string[];
    }
  | {
      readonly op: "trait";
      readonly facet: TraitFacet;
      readonly key: string;
      readonly statement: string;
      readonly confidence: number;
      readonly sources: readonly string[];
    };

/** Default prompt. The improvement loop may propose a different one, only through the sealed gate. */
export const DREAM_V2_SYSTEM_PROMPT = `You consolidate an assistant's memory of its owner while he is away.
You receive dated memory lines labelled m1, m2, ... Output ONLY a JSON object {"ops":[...]} using these operations:
- {"op":"entity","kind":"project|person|system|tool|place|organization|topic","name":"canonical name","aliases":["other ways he refers to it, e.g. 'that system'"],"summary":"one line","sources":["m3"]}
- {"op":"fact","src":"entity name","rel":"short relation","dst":"entity name","fact":"one sentence about this one relation only, without places or times that belong to another fact","validFrom":"YYYY-MM-DD or null","exclusive":true if the relation can only have one current value (lives in, uses editor, status, deadline),"sources":["m1"]}
- {"op":"supersede","old":"m2","current":"m5","reason":"m5 updates m2"} only when both describe the same property of the same thing and m5 is newer
- {"op":"skill","name":"short name","trigger":"when he asks for this kind of work","steps":["the brief to hand a coding agent: the goal","what worked or failed before","how to check it is done"],"outcome":"success|failure","note":"what happened","sources":["m4","m7"]} a delegation playbook for work that recurs. Tess hands real work to agents, so steps are what to tell the agent. Cite EVERY line where this work happened; record attempts that failed as their own skill op with outcome failure
- {"op":"trait","facet":"preference|answer_style|rhythm|vocabulary|annoyance|constraint","key":"short key","statement":"Krish ...","confidence":0.3-0.8,"sources":["m1","m4"]} an inference about him, only with evidence
Rules: cite only labels you were shown. Never invent facts that are not in the lines. Never infer relationships between people. Prefer fewer, correct operations. If nothing is worth doing, output {"ops":[]}.`;

const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function dreamV2Prompt(memories: readonly DreamSourceMemory[]) {
  return memories
    .map(
      (m, i) =>
        `m${i + 1} [${fmt(m.at)}] (${m.layer}) ${m.text.replace(/\s+/g, " ").slice(0, 400)}`,
    )
    .join("\n");
}

// Small models often omit "exclusive"; these relations hold one current value regardless.
const SINGLE_VALUED =
  /^(lives?|lived|is based|based) in$|^(uses?|switched to) (editor|ide|shell|browser|os|phone|laptop)$|^works? (as|at|for)$|^(status|deadline|due|reports to|manager is|is located in|located in)$/i;
/** "I"/"me" in his own messages is the owner, not an entity called "I". */
const owner = (name: string) =>
  /^(i|me|my|myself|krish|(the )?(user|owner))$/i.test(name) ? "Krish" : name;
// Episodes start with how they arrived ("Typed:", "Said:"), which is not what they are about.
const topicWords = (text: string) => contentWords(text.replace(/^\s*(typed|said):\s*/i, ""));
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const parseDay = (v: unknown) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
};

export interface DreamParseResult {
  readonly ops: readonly DreamOp[];
  readonly rejected: readonly { readonly raw: unknown; readonly reason: string }[];
}

/** Validates model output: shape, enums, cited labels, and one-way time on supersession. */
export function parseDreamV2(
  output: string,
  memories: readonly DreamSourceMemory[],
  maxOps = 40,
): DreamParseResult {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start)
    return { ops: [], rejected: [{ raw: output.slice(0, 200), reason: "no json" }] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return { ops: [], rejected: [{ raw: output.slice(0, 200), reason: "invalid json" }] };
  }
  const list = (parsed as { ops?: unknown }).ops;
  if (!Array.isArray(list)) return { ops: [], rejected: [{ raw: parsed, reason: "no ops array" }] };
  const label = new Map(memories.map((m, i) => [`m${i + 1}`, m]));
  const cite = (v: unknown) => {
    const ids = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    if (ids.length === 0 || !ids.every((id) => label.has(id))) return null;
    return [...new Set(ids)].map((id) => label.get(id)!.id);
  };
  const ops: DreamOp[] = [];
  const rejected: { raw: unknown; reason: string }[] = [];
  for (const raw of list.slice(0, maxOps * 2)) {
    if (ops.length >= maxOps) break;
    const r = raw as Record<string, unknown>;
    const reject = (reason: string) => rejected.push({ raw, reason });
    switch (r.op) {
      case "entity": {
        const sources = cite(r.sources);
        const kind = str(r.kind, 20) as EntityKind;
        const name = str(r.name, 120);
        if (!sources) reject("uncited");
        else if (!(ENTITY_KINDS as readonly string[]).includes(kind) || !name) reject("bad entity");
        else
          ops.push({
            op: "entity",
            kind,
            name,
            aliases: (Array.isArray(r.aliases) ? r.aliases : [])
              .map((a) => str(a, 60).toLowerCase())
              .filter((a) => a && a !== name.toLowerCase())
              .slice(0, 5),
            summary: str(r.summary, 300),
            sources,
          });
        break;
      }
      case "fact": {
        const sources = cite(r.sources);
        const fact = {
          src: owner(str(r.src, 120)),
          rel: str(r.rel, 60),
          dst: owner(str(r.dst, 120)),
          fact: str(r.fact, 300),
        };
        if (!sources) reject("uncited");
        else if (!fact.src || !fact.rel || !fact.dst || !fact.fact) reject("bad fact");
        else
          ops.push({
            op: "fact",
            ...fact,
            validFrom: parseDay(r.validFrom),
            exclusive: r.exclusive === true || SINGLE_VALUED.test(fact.rel),
            sources,
          });
        break;
      }
      case "supersede": {
        const old = label.get(str(r.old, 10));
        const current = label.get(str(r.current, 10));
        if (!old || !current || old.id === current.id) reject("uncited");
        else if (current.at < old.at) reject("supersession goes back in time");
        else if (![...topicWords(old.text)].some((w) => topicWords(current.text).has(w)))
          reject("supersession between unrelated lines");
        else
          ops.push({
            op: "supersede",
            old: old.id,
            current: current.id,
            reason: str(r.reason, 200),
          });
        break;
      }
      case "skill": {
        const sources = cite(r.sources);
        const steps = (Array.isArray(r.steps) ? r.steps : [])
          .map((s) => str(s, 200))
          .filter(Boolean);
        const outcome =
          r.outcome === "failure" ? "failure" : r.outcome === "success" ? "success" : null;
        if (!sources) reject("uncited");
        else if (!str(r.name, 80) || steps.length === 0 || !outcome) reject("bad skill");
        else
          ops.push({
            op: "skill",
            name: str(r.name, 80),
            trigger: str(r.trigger, 200) || str(r.name, 80),
            steps: steps.slice(0, 12),
            outcome,
            note: str(r.note, 300),
            sources,
          });
        break;
      }
      case "trait": {
        const sources = cite(r.sources);
        const facet = str(r.facet, 20) as TraitFacet;
        if (!sources) reject("uncited");
        else if (!(TRAIT_FACETS as readonly string[]).includes(facet) || facet === "relationship")
          reject("bad facet");
        else if (!str(r.statement, 240) || !str(r.key, 60)) reject("bad trait");
        else
          ops.push({
            op: "trait",
            facet,
            key: str(r.key, 60),
            statement: str(r.statement, 240),
            confidence: Math.max(0.1, Math.min(0.8, Number(r.confidence) || 0.5)),
            sources,
          });
        break;
      }
      default:
        reject("unknown op");
    }
  }
  return { ops, rejected };
}

export interface DreamApplyResult {
  readonly applied: readonly MindReviewEntry[];
  readonly skipped: readonly { readonly op: DreamOp; readonly reason: string }[];
}

/**
 * Applies validated operations for one subject. Each change is applied immediately but stays
 * reversible: it gets a review-journal entry the owner can reject or roll back.
 */
interface DreamStores {
  readonly graph: KnowledgeGraph;
  readonly skills: SkillLibrary;
  readonly owner: OwnerModel;
  readonly personal: PersonalMemoryStore;
  readonly journal: MindReviewJournal;
  readonly proactivity?: ProactivityMeter;
  readonly sceneDecisions?: SceneDecisionStats;
  readonly clips?: LearningClips;
}

export class DreamApplier {
  readonly #db: TessDatabase;
  readonly stores: DreamStores;
  constructor(db: TessDatabase, stores: DreamStores) {
    ensureMindSchema(db);
    this.#db = db;
    this.stores = stores;
    stores.journal.register("graph", { revert: (id) => stores.graph.revertFact(id) });
    stores.journal.register("skill", {
      revert: (ids) => ids.split(",").forEach((id) => stores.skills.revertEvidence(id)),
    });
    stores.journal.register("trait", { revert: (id) => stores.owner.revert(id) });
    stores.journal.register("dream", {
      revert: (refId) => {
        const [old, current] = refId.split(">");
        this.#db.sql
          .prepare(
            "UPDATE memories SET supersededBy=NULL, revision=revision+1 WHERE id=? AND supersededBy=?",
          )
          .run(old ?? "", current ?? "");
      },
    });
    if (stores.proactivity) {
      const meter = stores.proactivity;
      stores.journal.register("proactivity", {
        revert: (refId) => {
          if (!meter.restoreSnapshot(refId)) {
            throw new Error("Proactivity rollback snapshot is missing or unreadable.");
          }
        },
      });
    }
    if (stores.sceneDecisions) {
      const sceneDecisions = stores.sceneDecisions;
      const meter = stores.proactivity;
      stores.journal.register("scene-decision", {
        revert: (refId) => {
          const [sceneRef, meterRef] = refId.split(":");
          if (!sceneRef || !sceneDecisions.restoreSnapshot(sceneRef)) {
            throw new Error("Scene-decision rollback snapshot is missing or unreadable.");
          }
          if (!meter || !meterRef || !meter.restoreSnapshot(meterRef)) {
            throw new Error("Scene-decision meter rollback snapshot is missing or unreadable.");
          }
        },
      });
    }
  }

  /** Consolidates pending scene-decision outcomes and the meter shift they imply as one reversible entry. */
  consolidateSceneDecisions(input: {
    readonly actor: string;
    readonly now?: number;
  }): SceneDecisionDreamConsolidation | null {
    if (!this.stores.sceneDecisions || !this.stores.proactivity) return null;
    return this.stores.sceneDecisions.consolidateDream({
      journal: this.stores.journal,
      proactivity: this.stores.proactivity,
      actor: input.actor,
      ...(this.stores.clips ? { clips: this.stores.clips } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  /** Consolidates the day's proactive-note feedback into the meter as a reversible journal entry. */
  consolidateProactivity(input: {
    readonly actor: string;
    readonly feedback?: readonly ProactivityFeedbackEvent[];
    readonly now?: number;
  }): ProactivityDreamConsolidation | null {
    if (!this.stores.proactivity) return null;
    return this.stores.proactivity.consolidateDream({
      journal: this.stores.journal,
      actor: input.actor,
      ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  apply(input: {
    readonly ops: readonly DreamOp[];
    readonly subject: MemorySubject;
    readonly scope: string;
    readonly actor: string;
  }): DreamApplyResult {
    const { graph, skills, owner, personal, journal } = this.stores;
    const applied: MindReviewEntry[] = [];
    const skipped: { op: DreamOp; reason: string }[] = [];
    const ensure = (name: string, kind: EntityKind = "topic") =>
      graph.resolve(name, input.subject).status === "resolved"
        ? (graph.resolve(name, input.subject) as { entity: { id: string } }).entity.id
        : graph.upsertEntity({ kind, name, subject: input.subject }).entity.id;
    const ordered = [
      ...input.ops.filter((o) => o.op === "entity"),
      ...input.ops.filter((o) => o.op !== "entity"),
    ];
    for (const op of ordered) {
      try {
        // Alias writes open their own transaction, so entity ops run outside the per-op one.
        const run =
          op.op === "entity"
            ? (fn: () => void) => fn()
            : (fn: () => void) => this.#db.transaction(fn);
        run(() => {
          switch (op.op) {
            case "entity": {
              const { entity } = graph.upsertEntity({
                kind: op.kind,
                name: op.name,
                subject: input.subject,
                summary: op.summary,
              });
              const known = new Set(
                personal
                  .listAliases()
                  .filter((a) => a.entityId === entity.id && a.subject === input.subject)
                  .map((a) => a.phrase),
              );
              for (const alias of op.aliases.filter((a) => !known.has(a)))
                personal.addAlias({
                  phrase: alias,
                  entityId: entity.id,
                  scope: input.scope,
                  subject: input.subject,
                  sourceId: op.sources[0]!,
                });
              break;
            }
            case "fact": {
              const result = graph.addFact({
                src: ensure(op.src),
                rel: op.rel,
                dst: ensure(op.dst),
                fact: op.fact,
                subject: input.subject,
                validFrom: op.validFrom,
                sources: op.sources,
                exclusive: op.exclusive,
              });
              applied.push(
                journal.record({
                  system: "graph",
                  refId: result.fact.id,
                  summary: op.fact,
                  after: op.fact,
                  before: result.invalidated.length
                    ? `closed ${result.invalidated.length} older fact(s)`
                    : null,
                  evidence: op.sources,
                  actor: input.actor,
                  status: "applied",
                }),
              );
              break;
            }
            case "supersede": {
              const rows = this.#db.sql
                .prepare("SELECT id, subject, text FROM memories WHERE id IN (?, ?)")
                .all(op.old, op.current);
              if (rows.length !== 2 || rows.some((r) => r.subject !== input.subject))
                throw new Error("supersede across subjects");
              const r = this.#db.sql
                .prepare(
                  "UPDATE memories SET supersededBy=?, revision=revision+1 WHERE id=? AND supersededBy IS NULL",
                )
                .run(op.current, op.old);
              if (!r.changes) throw new Error("already superseded");
              const oldText = String(rows.find((x) => x.id === op.old)?.text ?? "");
              const newText = String(rows.find((x) => x.id === op.current)?.text ?? "");
              applied.push(
                journal.record({
                  system: "dream",
                  refId: `${op.old}>${op.current}`,
                  summary: op.reason || "newer memory replaces older one",
                  before: oldText.slice(0, 300),
                  after: newText.slice(0, 300),
                  evidence: [op.old, op.current],
                  actor: input.actor,
                  status: "applied",
                }),
              );
              break;
            }
            case "skill": {
              // One piece of evidence per cited episode, so three fixes count as three successes.
              const results = op.sources.map((source) =>
                skills.promote({ ...op, subject: input.subject, source }),
              );
              const result = { evidenceId: results.map((r) => r.evidenceId).join(",") };
              applied.push(
                journal.record({
                  system: "skill",
                  refId: result.evidenceId,
                  summary: `${op.outcome === "success" ? "Learned" : "Recorded failure of"} skill: ${op.name}`,
                  after: op.steps.join(" → "),
                  evidence: op.sources,
                  actor: input.actor,
                  status: "applied",
                }),
              );
              break;
            }
            case "trait": {
              const result = owner.observe({
                facet: op.facet,
                key: op.key,
                statement: op.statement,
                subject: input.subject,
                evidence: op.sources,
                confidence: op.confidence,
              });
              if (result.change === "created" || result.change === "superseded")
                applied.push(
                  journal.record({
                    system: "trait",
                    refId: result.trait.id,
                    summary: `${op.statement} (inferred)`,
                    before: result.previous?.statement ?? null,
                    after: op.statement,
                    evidence: op.sources,
                    actor: input.actor,
                    status: "applied",
                  }),
                );
              break;
            }
          }
        });
      } catch (error) {
        skipped.push({ op, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { applied, skipped };
  }
}
