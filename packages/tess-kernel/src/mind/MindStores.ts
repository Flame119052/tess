// oxlint-disable effecttsgo/extends-native-error -- this standalone kernel package has no Effect runtime.
import type { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { InjectionJournal } from "./AdaptiveRetrieval.ts";
import { DreamApplier } from "./DreamV2.ts";
import { MindEventLog } from "./EventLog.ts";
import { HybridRetriever } from "./HybridRetriever.ts";
import { LearningClips } from "./LearningClips.ts";
import { KnowledgeGraph } from "./KnowledgeGraph.ts";
import { MoodBaseline } from "./MoodBaseline.ts";
import { OwnerModel } from "./OwnerModel.ts";
import { Persona } from "./Persona.ts";
import { ProactivityMeter } from "./ProactivityMeter.ts";
import { SceneDecisionStats } from "./SceneDecisionStats.ts";
import { NoopVoiceEraseTransport, type VoiceEraseTransport } from "./VoiceErase.ts";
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
  readonly proactivity: ProactivityMeter;
  readonly sceneDecisions: SceneDecisionStats;
  /** What a future name-head retrain should listen to; bounded, and no audio yet. */
  readonly clips: LearningClips;
  /** Which injected memories replies used, and when an injection missed; ids only. */
  readonly injection: InjectionJournal;
  readonly retriever: HybridRetriever;
  readonly dream: DreamApplier;
  /** Erases everything the mind derived from these sessions, memories, times or tokens. */
  readonly erase: (input: MindErasure) => MindErasureResult;
  /** What `erase` would remove, without removing it. */
  readonly previewErase: (input: MindErasure) => MindErasureResult;
  /** Mind rows that still carry any of the tokens, or meta and event bodies of the sessions. */
  readonly remaining: (input: MindErasure) => number;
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
  /**
   * Memory scopes the same-message expansion may reach. Omitted means every scope, which is what
   * an unscoped owner erasure wants; a project-scoped caller passes its own scope so a live row
   * that shares a message in another scope keeps its metadata and derived traits.
   */
  readonly scopes?: readonly string[];
  readonly subject?: string;
  readonly from?: number;
  readonly to?: number;
  /** Millisecond aliases for callers using the voice storage budget's since/until vocabulary. */
  readonly since?: number;
  readonly until?: number;
  /** Literal strings of the incident; any mind row whose text holds one is deleted. */
  readonly tokens?: readonly string[];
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
  /** Rows deleted because their own text held an incident token. */
  readonly tokenRows: number;
  /** Pending scene-decision envelopes inside the erased time range. */
  readonly sceneEvents: number;
}

/** Mind text columns an incident token can hide in. */
const TEXT_COLUMNS: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
  ["mind_edges", "id", ["fact"]],
  ["mind_traits", "id", ["statement", "key"]],
  ["mind_entities", "id", ["name", "summary"]],
  ["mind_skills", "id", ["name", "trigger", "steps"]],
  ["mind_skill_evidence", "id", ["note"]],
  ["mind_reviews", "id", ["summary", "before", "after"]],
  ["mind_log_bodies", "event_id", ["payload"]],
  ["mind_kv", "key", ["value"]],
];
const likeOf = (token: string) => `%${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const tokensOf = (input: MindErasure) =>
  [...new Set((input.tokens ?? []).map((t) => t.trim()).filter((t) => t.length >= 4))].slice(0, 24);

function tokenMatches(db: TessDatabase, input: MindErasure) {
  const out: { table: string; key: string; id: string }[] = [];
  for (const token of tokensOf(input))
    for (const [table, key, columns] of TEXT_COLUMNS)
      for (const r of db.sql
        .prepare(
          `SELECT ${key} AS id FROM ${table} WHERE ${columns.map((c) => `${c} LIKE ?1 ESCAPE '\\'`).join(" OR ")}`,
        )
        .all(likeOf(token)))
        out.push({ table, key, id: String(r.id) });
  return out;
}

class DryRun extends Error {
  readonly result: MindErasureResult;
  constructor(result: MindErasureResult) {
    super("dry run");
    this.result = result;
  }
}

const ids = (text: unknown) => JSON.parse(String(text)) as string[];

function eraseMind(
  db: TessDatabase,
  events: MindEventLog,
  rawInput: MindErasure,
  dryRun = false,
  sceneDecisions?: SceneDecisionStats,
  clips?: LearningClips,
): MindErasureResult {
  const input: MindErasure = {
    ...rawInput,
    ...(rawInput.from === undefined && rawInput.since !== undefined
      ? { from: rawInput.since }
      : {}),
    ...(rawInput.to === undefined && rawInput.until !== undefined ? { to: rawInput.until } : {}),
  };
  const sessions = input.sessionIds ?? [];
  const ranged = input.from !== undefined || input.to !== undefined;
  const scoped = input.scopes ? 1 : null;
  return db.transaction(() => {
    const eventBodies = events.erase(input);
    const sceneEvents = sceneDecisions?.eraseTimeRange(input) ?? 0;
    clips?.eraseTimeRange(input);
    const gone = new Set(input.memoryIds ?? []);
    for (const token of tokensOf(input))
      for (const r of db.sql
        .prepare("SELECT id FROM memories WHERE text LIKE ? ESCAPE '\\'")
        .all(likeOf(token)))
        gone.add(String(r.id));
    if (input.subject)
      for (const r of db.sql.prepare("SELECT id FROM memories WHERE subject=?").all(input.subject))
        gone.add(String(r.id));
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
    if (gone.size > 0)
      for (const r of db.sql
        .prepare(
          `SELECT DISTINCT same.memory_id FROM mind_memory_meta mm
           JOIN mind_memory_meta same ON same.message_id = mm.message_id
             AND same.session_id IS mm.session_id
           JOIN memories m ON m.id = same.memory_id
           WHERE mm.memory_id IN (SELECT value FROM json_each(?)) AND mm.message_id IS NOT NULL
             AND (? IS NULL OR m.scope IN (SELECT value FROM json_each(?)))`,
        )
        .all(JSON.stringify([...gone]), scoped, JSON.stringify(input.scopes ?? [])))
        gone.add(String(r.memory_id));
    // Memories another eraser already deleted leave their meta behind; it goes with them. Their ids
    // join after the same-message expansion, so a leftover cannot reach a live row in another scope.
    for (const r of db.sql
      .prepare(
        "SELECT memory_id FROM mind_memory_meta WHERE memory_id NOT IN (SELECT id FROM memories)",
      )
      .all())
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
    let tokenRows = 0;
    for (const m of tokenMatches(db, input))
      tokenRows += Number(
        db.sql.prepare(`DELETE FROM ${m.table} WHERE ${m.key}=?`).run(m.id).changes,
      );
    const result = {
      eventBodies,
      memoryIds: [...gone],
      facts,
      entities,
      traits,
      reviews,
      skillEvidence,
      tokenRows,
      sceneEvents,
    };
    if (dryRun) throw new DryRun(result);
    return result;
  });
}

function remainingMind(
  db: TessDatabase,
  input: MindErasure,
  sceneDecisions?: SceneDecisionStats,
  clips?: LearningClips,
) {
  const sessions = JSON.stringify(input.sessionIds ?? []);
  const from = input.from ?? input.since ?? 0;
  const to = input.to ?? input.until ?? Number.MAX_SAFE_INTEGER;
  const ranged =
    input.from !== undefined ||
    input.to !== undefined ||
    input.since !== undefined ||
    input.until !== undefined;
  const sceneEvents =
    ranged && sceneDecisions
      ? [...sceneDecisions.pending(), ...sceneDecisions.state().recent].filter(
          (event) => event.at >= from && event.at <= to,
        ).length
      : 0;
  const scalar = (sql: string, ...args: (string | number)[]) =>
    Number(db.sql.prepare(sql).get(...args)?.n ?? 0);
  const clipRows = ranged && clips ? clips.countInRange({ from, to }) : 0;
  return (
    clipRows +
    sceneEvents +
    tokenMatches(db, input).length +
    scalar(
      "SELECT COUNT(*) AS n FROM mind_memory_meta WHERE session_id IN (SELECT value FROM json_each(?))",
      sessions,
    ) +
    scalar(
      `SELECT COUNT(*) AS n FROM mind_log_bodies WHERE event_id IN
       (SELECT id FROM mind_log WHERE session_id IN (SELECT value FROM json_each(?)))`,
      sessions,
    ) +
    scalar(
      "SELECT COUNT(*) AS n FROM mind_injection WHERE memory_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(input.memoryIds ?? []),
    )
  );
}

/** All mind stores over one tess.sqlite, so a change and its journal entry share a transaction. */
export function createMindStores(
  db: TessDatabase,
  personal: PersonalMemoryStore,
  options: { readonly voiceErase?: VoiceEraseTransport } = {},
): MindStores {
  const voiceErase = options.voiceErase ?? new NoopVoiceEraseTransport();
  const reviews = new MindReviewJournal(db);
  const graph = new KnowledgeGraph(db);
  const skills = new SkillLibrary(db);
  const owner = new OwnerModel(db);
  const events = new MindEventLog(db);
  const proactivity = new ProactivityMeter(db);
  const sceneDecisions = new SceneDecisionStats(db);
  const clips = new LearningClips(db);
  return {
    events,
    erase: (input) => {
      const result = eraseMind(db, events, input, false, sceneDecisions);
      const since = input.since ?? input.from;
      const until = input.until ?? input.to;
      if (input.subject || since !== undefined || until !== undefined) {
        try {
          const sent = voiceErase.erase({
            ...(input.subject ? { subject: input.subject } : {}),
            ...(since !== undefined ? { since: since / 1000 } : {}),
            ...(until !== undefined ? { until: until / 1000 } : {}),
          });
          void Promise.resolve(sent).catch(() => undefined);
        } catch {
          // A voice receiver can be offline; local erasure still completes.
        }
      }
      return result;
    },
    previewErase: (input) => {
      try {
        return eraseMind(db, events, input, true, sceneDecisions, clips);
      } catch (error) {
        if (error instanceof DryRun) return error.result;
        throw error;
      }
    },
    remaining: (input) => remainingMind(db, input, sceneDecisions, clips),
    policyProbes: () => policyProbeSet(db),
    reviews,
    graph,
    skills,
    owner,
    mood: new MoodBaseline(db),
    persona: new Persona(db),
    proactivity,
    sceneDecisions,
    clips,
    injection: new InjectionJournal(db),
    retriever: new HybridRetriever(db, graph),
    dream: new DreamApplier(db, {
      graph,
      skills,
      owner,
      personal,
      journal: reviews,
      proactivity,
      sceneDecisions,
      clips,
    }),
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
