// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";
import { HashChainLedger } from "../ledger/HashChainLedger.ts";
import type { MemoryLayer, MemorySubject } from "../memory/MemoryStore.ts";
import { containsSecretLike, redact } from "../memory/redact.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";

export type DreamOperation = "upsert_memory" | "archive_memory";

export type DreamProposal = {
  readonly operation?: DreamOperation;
  readonly subject: MemorySubject;
  readonly scope: string;
  /** Required for `upsert_memory`; archive proposals default it to the target's current text. */
  readonly text?: string;
  readonly reason: string;
  readonly sourceIds: readonly string[];
  readonly targetId?: string;
  readonly layer?: MemoryLayer;
};

type Row = Record<string, NodeSqlite.SQLOutputValue>;

const clean = (value: string, limit: number) => {
  const redacted = redact(value).trim();
  const result = containsSecretLike(redacted) ? "[redacted]" : redacted;
  if (!result || result.length > limit) throw new Error("Invalid dream field.");
  return result;
};

const operations = new Set<DreamOperation>(["upsert_memory", "archive_memory"]);
const layers = new Set<MemoryLayer>(["semantic", "episodic", "procedural", "profile"]);

const operationOf = (value: NodeSqlite.SQLOutputValue | undefined): DreamOperation => {
  if (value === "upsert_memory" || value === "archive_memory") return value;
  throw new Error("Invalid dream operation.");
};

const layerOf = (value: NodeSqlite.SQLOutputValue | undefined): MemoryLayer => {
  if (value === "episodic" || value === "semantic" || value === "procedural" || value === "profile")
    return value;
  throw new Error("Invalid dream layer.");
};

const subjectOf = (value: NodeSqlite.SQLOutputValue | undefined): MemorySubject => {
  const subject = String(value ?? "");
  if (subject === "owner" || subject === "unknown") return subject;
  if (/^guest:[^\s:]+$/.test(subject)) return `guest:${subject.slice(6)}`;
  throw new Error("Invalid dream subject.");
};

const parseSources = (raw: NodeSqlite.SQLOutputValue | undefined) => {
  const parsed: unknown = JSON.parse(String(raw));
  if (!Array.isArray(parsed)) throw new Error("Invalid dream evidence.");
  return parsed.map((source: unknown) => {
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
};

const signature = (row: {
  readonly operation: DreamOperation;
  readonly subject: string;
  readonly scope: string;
  readonly text: string;
  readonly targetId: string | null;
}) => [row.operation, row.subject, row.scope, row.targetId ?? "", row.text].join("\u0000");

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
    let inserted = 0;
    this.#db.transaction(() => {
      const pendingSignatures = new Set(
        this.#db.sql
          .prepare(
            "SELECT operation,subject,scope,text,target_id FROM dream_changes WHERE status='pending'",
          )
          .all()
          .map((row) =>
            signature({
              operation: operationOf(row.operation),
              subject: String(row.subject),
              scope: String(row.scope),
              text: String(row.text),
              targetId: row.target_id === null ? null : String(row.target_id),
            }),
          ),
      );
      let runCreated = false;
      for (const proposal of proposals) {
        const operation = proposal.operation ?? "upsert_memory";
        if (!operations.has(operation)) throw new Error("Invalid dream operation.");
        const sourceIds = [...new Set(proposal.sourceIds)];
        if (!sourceIds.length || sourceIds.length > 100)
          throw new Error("Dream evidence is required.");
        const sources = sourceIds.map((id) => {
          const row = this.#db.sql
            .prepare(
              "SELECT id,revision FROM memories WHERE id=? AND subject=? AND scope=? AND supersededBy IS NULL AND archived=0",
            )
            .get(id, proposal.subject, proposal.scope);
          if (!row) throw new Error("Dream evidence is unavailable.");
          return { id: String(row.id), revision: Number(row.revision) };
        });
        const target =
          proposal.targetId === undefined
            ? undefined
            : this.#db.sql
                .prepare(
                  "SELECT id,revision,text,layer FROM memories WHERE id=? AND scope=? AND subject=? AND supersededBy IS NULL AND archived=0",
                )
                .get(proposal.targetId, proposal.scope, proposal.subject);
        if (proposal.targetId !== undefined && !target)
          throw new Error("Dream target is unavailable.");
        if (operation === "archive_memory" && target === undefined)
          throw new Error("Dream archive target is required.");
        const layer = proposal.layer ?? (target ? layerOf(target.layer) : "semantic");
        if (!layers.has(layer)) throw new Error("Invalid dream layer.");
        const text =
          operation === "archive_memory"
            ? clean(proposal.text ?? String(target?.text ?? ""), 65536)
            : clean(proposal.text ?? "", 65536);
        const changeSignature = signature({
          operation,
          subject: proposal.subject,
          scope: proposal.scope,
          text,
          targetId: target?.id === undefined ? null : String(target.id),
        });
        if (pendingSignatures.has(changeSignature)) continue;
        if (!runCreated) {
          this.#db.sql
            .prepare("INSERT INTO dream_runs(id,created,model,status) VALUES(?,?,?,'ready')")
            .run(dreamId, this.#db.now(), clean(model, 500));
          runCreated = true;
        }
        pendingSignatures.add(changeSignature);
        this.#db.sql
          .prepare(`INSERT INTO dream_changes
          (id,dream_id,subject,scope,text,reason,sources,target_id,target_revision,status,previous_text,layer,operation)
          VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?)`)
          .run(
            NodeCrypto.randomUUID(),
            dreamId,
            proposal.subject,
            clean(proposal.scope, 300),
            text,
            clean(proposal.reason, 2000),
            JSON.stringify(sources),
            target?.id ?? null,
            target?.revision ?? null,
            target?.text ?? null,
            layer,
            operation,
          );
        inserted += 1;
      }
      if (inserted > 0) this.#ledger.append("propose", dreamId, inserted);
    });
    return inserted === 0 ? null : dreamId;
  }

  list(dreamId: string) {
    const dream = this.#db.sql
      .prepare("SELECT id,created,model,status FROM dream_runs WHERE id=?")
      .get(dreamId);
    if (!dream) throw new Error("Unknown dream.");
    const changes = this.#db.sql
      .prepare(`SELECT id,subject,scope,text,reason,sources,target_id,target_revision,
      status,result_id,result_revision,previous_text,layer,operation FROM dream_changes WHERE dream_id=? ORDER BY rowid`)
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
        return {
          id: String(row.id),
          operation: operationOf(row.operation),
          subject: String(row.subject),
          scope: String(row.scope),
          text: String(row.text),
          reason: String(row.reason),
          layer: String(row.layer),
          sources: parseSources(row.sources),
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

  #checkEvidence(change: Row) {
    const stale = this.#db.sql
      .prepare(`SELECT COUNT(*) AS count FROM json_each(?) source
      LEFT JOIN memories m ON m.id=json_extract(source.value,'$.id')
      WHERE m.id IS NULL OR m.revision != json_extract(source.value,'$.revision')
        OR m.subject != ? OR m.scope != ? OR m.supersededBy IS NOT NULL OR m.archived != 0`)
      .get(String(change.sources), String(change.subject), String(change.scope));
    if (Number(stale?.count) !== 0) throw new Error("Dream evidence changed.");
  }

  #deriveAlias(input: {
    readonly text: string;
    readonly scope: string;
    readonly subject: MemorySubject;
    readonly sourceId: string;
  }) {
    const match = input.text.match(
      /^([\p{L}\p{N} _-]{2,60})\s+(?:means|stands for)\s+([\p{L}\p{N}:._ /-]{2,120})\.?$/iu,
    );
    if (!match?.[1] || !match[2]) return;
    const phrase = match[1].trim().toLocaleLowerCase("en-US");
    const entityId = match[2].trim();
    if (!phrase || phrase.length > 240 || !entityId || entityId.length > 240) return;
    this.#db.sql
      .prepare(
        "INSERT OR IGNORE INTO memory_aliases(id,phrase,entity_id,scope,subject,source_id,created) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        NodeCrypto.randomUUID(),
        phrase,
        entityId,
        input.scope,
        input.subject,
        input.sourceId,
        this.#db.now(),
      );
  }

  #refreshContextBriefing(input: {
    readonly subject: MemorySubject;
    readonly scope: string;
    readonly dreamId: string;
    readonly changeId: string;
  }) {
    this.#db.sql
      .prepare("DELETE FROM memory_context_cache WHERE subject=? AND scope=?")
      .run(input.subject, input.scope);
    const rows = this.#db.sql
      .prepare(`SELECT id,revision,text,layer,created FROM memories
      WHERE subject=? AND scope=? AND supersededBy IS NULL AND archived=0
      ORDER BY pinned DESC,created DESC,id LIMIT 8`)
      .all(input.subject, input.scope);
    const stable = rows
      .filter((row) => row.layer === "profile" || row.layer === "semantic")
      .slice(0, 4);
    const decisions = rows
      .filter((row) => row.layer === "episodic" && String(row.text).startsWith("Decision:"))
      .slice(0, 2);
    const lines = [
      ...stable.map((row) => `Memory: ${String(row.text)}`),
      ...decisions.map((row) => `Recent decision: ${String(row.text).slice(10)}`),
    ];
    if (lines.length === 0) return;
    const now = this.#db.now();
    const sources = rows.map((row) => ({ id: String(row.id), revision: Number(row.revision) }));
    this.#db.sql
      .prepare(`INSERT INTO memory_context_cache
      (id,subject,scope,text,sources,dream_id,change_id,created,valid_until)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(
        NodeCrypto.randomUUID(),
        input.subject,
        input.scope,
        `Precomputed context: ${lines.join(" | ")}`.slice(0, 1600),
        JSON.stringify(sources),
        input.dreamId,
        input.changeId,
        now,
        now + 86_400_000,
      );
  }

  accept(changeId: string) {
    return this.#db.transaction(() => {
      const change = this.#db.sql
        .prepare("SELECT * FROM dream_changes WHERE id=? AND status='pending'")
        .get(changeId);
      if (!change) throw new Error("Dream change is not pending.");
      this.#checkEvidence(change);
      const operation = operationOf(change.operation);
      const subject = subjectOf(change.subject);
      let resultId: string;
      let resultRevision = 1;
      let previousText: string | null = null;

      if (operation === "archive_memory") {
        resultId = String(change.target_id ?? "");
        const targetRevision = Number(change.target_revision);
        const archived = this.#db.sql
          .prepare(`UPDATE memories SET archived=1,revision=revision+1
          WHERE id=? AND subject=? AND scope=? AND revision=? AND supersededBy IS NULL AND archived=0`)
          .run(resultId, subject, String(change.scope), targetRevision);
        if (!archived.changes) throw new Error("Dream target changed.");
        resultRevision = targetRevision + 1;
      } else {
        resultId = NodeCrypto.randomUUID();
        if (change.target_id !== null) {
          const target = this.#db.sql
            .prepare(`SELECT text FROM memories WHERE id=? AND subject=? AND scope=?
            AND revision=? AND supersededBy IS NULL AND archived=0`)
            .get(
              String(change.target_id),
              subject,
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
            subject,
            String(change.layer),
          );
        this.#deriveAlias({
          text: String(change.text),
          scope: String(change.scope),
          subject,
          sourceId: resultId,
        });
      }

      this.#db.sql
        .prepare(`UPDATE dream_changes SET status='accepted',result_id=?,result_revision=?,
        previous_text=? WHERE id=?`)
        .run(resultId, resultRevision, previousText, changeId);
      this.#refreshContextBriefing({
        subject,
        scope: String(change.scope),
        dreamId: String(change.dream_id),
        changeId,
      });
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
        const operation = operationOf(change.operation);
        const result = this.#db.sql
          .prepare("SELECT revision,supersededBy,archived FROM memories WHERE id=?")
          .get(String(change.result_id));
        if (!result || result.revision !== change.result_revision || result.supersededBy !== null) {
          throw new Error("Dream result changed.");
        }
        const dependency = this.#db.sql
          .prepare(`SELECT 1 FROM dream_changes c, json_each(c.sources) s
          WHERE c.dream_id != ? AND c.status IN ('pending','accepted') AND json_extract(s.value,'$.id')=? LIMIT 1`)
          .get(dreamId, String(change.result_id));
        if (dependency) throw new Error("Dream result has later dependencies.");
        if (operation === "archive_memory") {
          if (result.archived !== 1) throw new Error("Dream result changed.");
          this.#db.sql
            .prepare("UPDATE memories SET archived=0,revision=revision+1 WHERE id=?")
            .run(String(change.result_id));
        } else {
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
          this.#db.sql
            .prepare("DELETE FROM memory_aliases WHERE source_id=?")
            .run(String(change.result_id));
          this.#db.sql.prepare("DELETE FROM memories WHERE id=?").run(String(change.result_id));
        }
      }
      this.#db.sql
        .prepare(
          "UPDATE dream_changes SET status='rolled_back' WHERE dream_id=? AND status IN ('pending','accepted')",
        )
        .run(dreamId);
      this.#db.sql.prepare("UPDATE dream_runs SET status='rolled_back' WHERE id=?").run(dreamId);
      const refreshed = new Set<string>();
      for (const change of changes) {
        const key = `${String(change.subject)}\u0000${String(change.scope)}`;
        if (refreshed.has(key)) continue;
        refreshed.add(key);
        this.#refreshContextBriefing({
          subject: subjectOf(change.subject),
          scope: String(change.scope),
          dreamId,
          changeId: String(change.id),
        });
      }
      this.#ledger.append("rollback", dreamId, changes.length);
    });
  }

  latestContextBriefing(input: { readonly subject: MemorySubject; readonly scope: string }) {
    const row = this.#db.sql
      .prepare(`SELECT id,text,sources,created,valid_until FROM memory_context_cache
      WHERE subject=? AND scope=? AND valid_until>?`)
      .get(input.subject, input.scope, this.#db.now());
    if (!row) return null;
    return {
      id: String(row.id),
      text: String(row.text),
      sources: parseSources(row.sources),
      created: Number(row.created),
      validUntil: Number(row.valid_until),
    };
  }
}
