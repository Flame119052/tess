import * as NodeCrypto from "node:crypto";
import { HashChainLedger } from "../ledger/HashChainLedger.ts";
import type { MemoryLayer, MemorySubject } from "../memory/MemoryStore.ts";
import { redact } from "../memory/redact.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";

export type DreamProposal = {
  readonly subject: MemorySubject;
  readonly scope: string;
  readonly text: string;
  readonly reason: string;
  readonly sourceIds: readonly string[];
  readonly targetId?: string;
  readonly layer?: MemoryLayer;
};

const clean = (value: string, limit: number) => {
  const result = redact(value).trim();
  if (!result || result.length > limit) throw new Error("Invalid dream field.");
  return result;
};

export class DreamJournal {
  readonly #db: TessDatabase;
  readonly #ledger: HashChainLedger;

  constructor(db: TessDatabase) {
    this.#db = db;
    this.#ledger = new HashChainLedger(db);
  }

  propose(model: string, proposals: readonly DreamProposal[]) {
    if (!proposals.length || proposals.length > 100) throw new Error("Invalid dream size.");
    const dreamId = NodeCrypto.randomUUID();
    this.#db.transaction(() => {
      this.#db.sql
        .prepare("INSERT INTO dream_runs(id,created,model,status) VALUES(?,?,?,'ready')")
        .run(dreamId, this.#db.now(), clean(model, 500));
      for (const proposal of proposals) {
        const sourceIds = [...new Set(proposal.sourceIds)];
        if (!sourceIds.length || sourceIds.length > 100)
          throw new Error("Dream evidence is required.");
        const sources = sourceIds.map((id) => {
          const row = this.#db.sql
            .prepare(
              "SELECT id,revision FROM memories WHERE id=? AND subject=? AND supersededBy IS NULL",
            )
            .get(id, proposal.subject);
          if (!row) throw new Error("Dream evidence is unavailable.");
          return { id: String(row.id), revision: Number(row.revision) };
        });
        const target =
          proposal.targetId === undefined
            ? undefined
            : this.#db.sql
                .prepare(
                  "SELECT id,revision,text,layer FROM memories WHERE id=? AND scope=? AND subject=? AND supersededBy IS NULL",
                )
                .get(proposal.targetId, proposal.scope, proposal.subject);
        if (proposal.targetId !== undefined && !target)
          throw new Error("Dream target is unavailable.");
        const layer = proposal.layer ?? (target ? String(target.layer) : "semantic");
        if (!["semantic", "episodic", "procedural", "profile"].includes(layer))
          throw new Error("Invalid dream layer.");
        this.#db.sql
          .prepare(`INSERT INTO dream_changes
          (id,dream_id,subject,scope,text,reason,sources,target_id,target_revision,status,previous_text,layer)
          VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`)
          .run(
            NodeCrypto.randomUUID(),
            dreamId,
            proposal.subject,
            clean(proposal.scope, 300),
            clean(proposal.text, 65536),
            clean(proposal.reason, 2000),
            JSON.stringify(sources),
            target?.id ?? null,
            target?.revision ?? null,
            target?.text ?? null,
            layer,
          );
      }
      this.#ledger.append("propose", dreamId, proposals.length);
    });
    return dreamId;
  }

  list(dreamId: string) {
    const dream = this.#db.sql
      .prepare("SELECT id,created,model,status FROM dream_runs WHERE id=?")
      .get(dreamId);
    if (!dream) throw new Error("Unknown dream.");
    const changes = this.#db.sql
      .prepare(`SELECT id,subject,scope,text,reason,sources,target_id,target_revision,
      status,result_id,result_revision,previous_text,layer FROM dream_changes WHERE dream_id=? ORDER BY rowid`)
      .all(dreamId);
    if (dream.status !== "ready" && dream.status !== "rolled_back")
      throw new Error("Invalid dream state.");
    return {
      id: String(dream.id),
      created: Number(dream.created),
      model: String(dream.model),
      status: dream.status,
      changes: changes.map((row) => {
        if (
          row.status !== "pending" &&
          row.status !== "accepted" &&
          row.status !== "rejected" &&
          row.status !== "rolled_back"
        )
          throw new Error("Invalid dream change state.");
        const parsed: unknown = JSON.parse(String(row.sources));
        if (!Array.isArray(parsed)) throw new Error("Invalid dream evidence.");
        const sources = parsed.map((source: unknown) => {
          if (
            !source ||
            typeof source !== "object" ||
            !("id" in source) ||
            !("revision" in source) ||
            typeof source.id !== "string" ||
            typeof source.revision !== "number"
          )
            throw new Error("Invalid dream evidence.");
          return { id: source.id, revision: source.revision };
        });
        return {
          id: String(row.id),
          subject: String(row.subject),
          scope: String(row.scope),
          text: String(row.text),
          reason: String(row.reason),
          layer: String(row.layer),
          sources,
          targetId: row.target_id === null ? null : String(row.target_id),
          targetRevision: row.target_revision === null ? null : Number(row.target_revision),
          previousText: row.previous_text === null ? null : String(row.previous_text),
          status: row.status,
          resultId: row.result_id === null ? null : String(row.result_id),
        };
      }),
    };
  }

  listRuns() {
    return this.#db.sql
      .prepare("SELECT id,created,model,status FROM dream_runs ORDER BY created DESC,id LIMIT 100")
      .all()
      .map((row) => ({
        id: String(row.id),
        created: Number(row.created),
        model: String(row.model),
        status: String(row.status),
      }));
  }

  reject(changeId: string) {
    this.#db.transaction(() => {
      const changed = this.#db.sql
        .prepare("UPDATE dream_changes SET status='rejected' WHERE id=? AND status='pending'")
        .run(changeId);
      if (!changed.changes) throw new Error("Dream change is not pending.");
      this.#ledger.append("dismiss", changeId);
    });
  }

  accept(changeId: string) {
    return this.#db.transaction(() => {
      const change = this.#db.sql
        .prepare("SELECT * FROM dream_changes WHERE id=? AND status='pending'")
        .get(changeId);
      if (!change) throw new Error("Dream change is not pending.");
      const stale = this.#db.sql
        .prepare(`SELECT COUNT(*) AS count FROM json_each(?) source
        LEFT JOIN memories m ON m.id=json_extract(source.value,'$.id')
        WHERE m.id IS NULL OR m.revision != json_extract(source.value,'$.revision')
          OR m.subject != ? OR m.supersededBy IS NOT NULL`)
        .get(String(change.sources), String(change.subject));
      if (Number(stale?.count) !== 0) throw new Error("Dream evidence changed.");
      const resultId = NodeCrypto.randomUUID();
      let previousText: string | null = null;
      if (change.target_id !== null) {
        const target = this.#db.sql
          .prepare(`SELECT text FROM memories WHERE id=? AND subject=? AND scope=?
          AND revision=? AND supersededBy IS NULL`)
          .get(
            String(change.target_id),
            String(change.subject),
            String(change.scope),
            Number(change.target_revision),
          );
        if (!target) throw new Error("Dream target changed.");
        previousText = String(target.text);
        this.#db.sql
          .prepare("UPDATE memories SET supersededBy=?,revision=revision+1 WHERE id=?")
          .run(resultId, String(change.target_id));
      }
      this.#db.sql
        .prepare(`INSERT INTO memories(id,kind,text,scope,provenance,confidence,created,subject,layer)
        VALUES(?,?,?,?,?,1,?,?,?)`)
        .run(
          resultId,
          change.layer === "episodic" ? "episodic" : "semantic",
          String(change.text),
          String(change.scope),
          `dream:${String(change.dream_id)}`,
          this.#db.now(),
          String(change.subject),
          String(change.layer),
        );
      this.#db.sql
        .prepare(`UPDATE dream_changes SET status='accepted',result_id=?,result_revision=1,
        previous_text=? WHERE id=?`)
        .run(resultId, previousText, changeId);
      this.#ledger.append("remember", resultId);
      return resultId;
    });
  }

  rollback(dreamId: string) {
    this.#db.transaction(() => {
      const run = this.#db.sql.prepare("SELECT status FROM dream_runs WHERE id=?").get(dreamId);
      if (run?.status !== "ready") throw new Error("Dream is not available for rollback.");
      const changes = this.#db.sql
        .prepare(
          "SELECT * FROM dream_changes WHERE dream_id=? AND status='accepted' ORDER BY rowid DESC",
        )
        .all(dreamId);
      for (const change of changes) {
        const result = this.#db.sql
          .prepare("SELECT revision,supersededBy FROM memories WHERE id=?")
          .get(String(change.result_id));
        if (!result || result.revision !== change.result_revision || result.supersededBy !== null) {
          throw new Error("Dream result changed.");
        }
        const dependency = this.#db.sql
          .prepare(`SELECT 1 FROM dream_changes c, json_each(c.sources) s
          WHERE c.dream_id != ? AND c.status IN ('pending','accepted') AND json_extract(s.value,'$.id')=? LIMIT 1`)
          .get(dreamId, String(change.result_id));
        if (dependency) throw new Error("Dream result has later dependencies.");
        if (change.target_id !== null) {
          const restored = this.#db.sql
            .prepare(`UPDATE memories SET supersededBy=NULL,revision=revision+1
            WHERE id=? AND supersededBy=? AND revision=?`)
            .run(
              String(change.target_id),
              String(change.result_id),
              Number(change.target_revision) + 1,
            );
          if (!restored.changes) throw new Error("Dream target changed.");
        }
        this.#db.sql.prepare("DELETE FROM memories WHERE id=?").run(String(change.result_id));
      }
      this.#db.sql
        .prepare(
          "UPDATE dream_changes SET status='rolled_back' WHERE dream_id=? AND status IN ('pending','accepted')",
        )
        .run(dreamId);
      this.#db.sql.prepare("UPDATE dream_runs SET status='rolled_back' WHERE id=?").run(dreamId);
      this.#ledger.append("rollback", dreamId, changes.length);
    });
  }
}
