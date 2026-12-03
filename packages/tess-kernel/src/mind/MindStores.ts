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
  readonly kv: {
    readonly get: (key: string) => { readonly value: string; readonly revision: number } | null;
    readonly set: (key: string, value: string, expectedRevision?: number) => number;
  };
}

/** All mind stores over one tess.sqlite, so a change and its journal entry share a transaction. */
export function createMindStores(db: TessDatabase, personal: PersonalMemoryStore): MindStores {
  const reviews = new MindReviewJournal(db);
  const graph = new KnowledgeGraph(db);
  const skills = new SkillLibrary(db);
  const owner = new OwnerModel(db);
  return {
    events: new MindEventLog(db),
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
