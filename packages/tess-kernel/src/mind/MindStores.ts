import type { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { DreamApplier } from "./DreamV2.ts";
import { MindEventLog } from "./EventLog.ts";
import { HybridRetriever } from "./HybridRetriever.ts";
import { KnowledgeGraph } from "./KnowledgeGraph.ts";
import { MoodBaseline } from "./MoodBaseline.ts";
import { OwnerModel } from "./OwnerModel.ts";
import { Persona } from "./Persona.ts";
import { MindReviewJournal } from "./ReviewJournal.ts";
import { SkillLibrary } from "./SkillLibrary.ts";
import { policyProbeSet } from "./PolicyTuner.ts";

export interface MindStores {
  readonly events: MindEventLog;
  readonly reviews: MindReviewJournal;
  readonly graph: KnowledgeGraph;
  readonly skills: SkillLibrary;
  readonly owner: OwnerModel;
  readonly mood: MoodBaseline;
  readonly persona: Persona;
  readonly retriever: HybridRetriever;
  readonly dream: DreamApplier;
  /** Erases everything the mind derived from these sessions, memories or times. */
  readonly erase: (input: MindErasure) => MindErasureResult;
  /** Raw owner turns usable as self-probes for tuning the context knobs. */
  readonly policyProbes: () => ReturnType<typeof policyProbeSet>;
  readonly kv: {
    readonly get: (key: string) => { readonly value: string; readonly revision: number } | null;
    readonly set: (key: string, value: string, expectedRevision?: number) => number;
  };
}

export interface MindErasure {
  readonly sessionIds?: readonly string[];
  readonly memoryIds?: readonly string[];
  readonly from?: number;
  readonly to?: number;
}
export interface MindErasureResult {
  readonly eventBodies: number;
  /** Memory rows are the memory store's to delete; the registry passes these ids on to it. */
  readonly memoryIds: readonly string[];
  readonly facts: number;
  readonly entities: number;
  readonly traits: number;
  readonly reviews: number;
  readonly skillEvidence: number;
}

const ids = (text: unknown) => JSON.parse(String(text)) as string[];

function eraseMind(db: TessDatabase, events: MindEventLog, input: MindErasure): MindErasureResult {
  const sessions = input.sessionIds ?? [];
  const ranged = input.from !== undefined || input.to !== undefined;
  return db.transaction(() => {
    const eventBodies = events.erase(input);
    const gone = new Set(input.memoryIds ?? []);
    if (sessions.length > 0 || ranged)
      for (const r of db.sql
        .prepare(
          `SELECT memory_id FROM mind_memory_meta
           WHERE session_id IN (SELECT value FROM json_each(?))
           OR (? AND event_at >= ? AND event_at <= ?)`,
        )
        .all(
          JSON.stringify(sessions),
          ranged ? 1 : 0,
          input.from ?? 0,
          input.to ?? Number.MAX_SAFE_INTEGER,
        ))
        gone.add(String(r.memory_id));
    const list = JSON.stringify([...gone]);
    const del = (table: string) => db.sql.prepare(`DELETE FROM ${table} WHERE id=?`);
    // Derived rows keep only the sources that survive; a row left with none is deleted, text and all.
    const prune = (table: string, column: string) => {
      let removed = 0;
      for (const r of db.sql
        .prepare(
          `SELECT id, ${column} AS refs FROM ${table}
           WHERE EXISTS (SELECT 1 FROM json_each(${column}) j WHERE j.value IN (SELECT value FROM json_each(?)))`,
        )
        .all(list)) {
        const left = ids(r.refs).filter((id) => !gone.has(id));
        if (left.length === 0) del(table).run(String(r.id));
        else
          db.sql
            .prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`)
            .run(JSON.stringify(left), String(r.id));
        removed++;
      }
      return removed;
    };
    const ends = db.sql
      .prepare(
        `SELECT src AS id FROM mind_edges WHERE EXISTS (SELECT 1 FROM json_each(sources) j WHERE j.value IN (SELECT value FROM json_each(?)))
         UNION SELECT dst FROM mind_edges WHERE EXISTS (SELECT 1 FROM json_each(sources) j WHERE j.value IN (SELECT value FROM json_each(?)))`,
      )
      .all(list, list)
      .map((r) => String(r.id));
    const facts = prune("mind_edges", "sources");
    // An entity that only erased facts mentioned goes too, unless an alias he set points at it.
    let entities = 0;
    for (const id of ends)
      entities += db.sql
        .prepare(
          `DELETE FROM mind_entities WHERE id=?
           AND NOT EXISTS (SELECT 1 FROM mind_edges WHERE src=?1 OR dst=?1)
           AND NOT EXISTS (SELECT 1 FROM memory_aliases WHERE entity_id=?1)`,
        )
        .run(id).changes as number;
    const traits = prune("mind_traits", "evidence");
    const reviews = prune("mind_reviews", "evidence");
    const touched = db.sql
      .prepare(
        "SELECT DISTINCT skill_id FROM mind_skill_evidence WHERE source IN (SELECT value FROM json_each(?))",
      )
      .all(list)
      .map((r) => String(r.skill_id));
    const skillEvidence = Number(
      db.sql
        .prepare("DELETE FROM mind_skill_evidence WHERE source IN (SELECT value FROM json_each(?))")
        .run(list).changes,
    );
    for (const skill of touched)
      if (
        Number(
          db.sql
            .prepare("SELECT COUNT(*) AS n FROM mind_skill_evidence WHERE skill_id=?")
            .get(skill)?.n,
        ) === 0
      )
        del("mind_skills").run(skill);
    db.sql
      .prepare("DELETE FROM mind_memory_meta WHERE memory_id IN (SELECT value FROM json_each(?))")
      .run(list);
    return {
      eventBodies,
      memoryIds: [...gone],
      facts,
      entities,
      traits,
      reviews,
      skillEvidence,
    };
  });
}

/** All mind stores over one tess.sqlite, so a change and its journal entry share a transaction. */
export function createMindStores(db: TessDatabase, personal: PersonalMemoryStore): MindStores {
  const reviews = new MindReviewJournal(db);
  const graph = new KnowledgeGraph(db);
  const skills = new SkillLibrary(db);
  const owner = new OwnerModel(db);
  const events = new MindEventLog(db);
  return {
    events,
    erase: (input) => eraseMind(db, events, input),
    policyProbes: () => policyProbeSet(db),
    reviews,
    graph,
    skills,
    owner,
    mood: new MoodBaseline(db),
    persona: new Persona(db),
    retriever: new HybridRetriever(db, graph),
    dream: new DreamApplier(db, { graph, skills, owner, personal, journal: reviews }),
    kv: {
      get: (key) => {
        const r = db.sql.prepare("SELECT value, revision FROM mind_kv WHERE key=?").get(key);
        return r ? { value: String(r.value), revision: Number(r.revision) } : null;
      },
      set: (key, value, expectedRevision) => {
        const current = db.sql.prepare("SELECT revision FROM mind_kv WHERE key=?").get(key);
        const revision = current ? Number(current.revision) : 0;
        if (expectedRevision !== undefined && expectedRevision !== revision)
          throw new Error("Setting changed since it was read.");
        db.sql
          .prepare(
            `INSERT INTO mind_kv(key,value,revision,updated) VALUES(?,?,1,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=revision+1, updated=excluded.updated`,
          )
          .run(key, value, db.now());
        return revision + 1;
      },
    },
  };
}
