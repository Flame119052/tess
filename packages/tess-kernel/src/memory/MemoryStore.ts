// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";
import { HashChainLedger } from "../ledger/HashChainLedger.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { containsSecretLike, redact } from "./redact.ts";

type Row = Record<string, NodeSqlite.SQLOutputValue>;
export interface RememberInput {
  text: string;
  kind: "semantic" | "episodic";
  scope: string;
  provenance: string;
  confidence?: number;
  supersedes?: string;
  expectedRevision?: number;
  embedding?: Float32Array;
  subject?: MemorySubject;
  layer?: MemoryLayer;
}
export type MemorySubject = "owner" | "unknown" | `guest:${string}`;
export type MemoryLayer = "episodic" | "semantic" | "procedural" | "profile";
export type ForgetSelector = { id: string } | { query: string } | { all: true };
const columns =
  "m.id,m.kind,m.text,m.scope,m.provenance,m.confidence,m.pinned,m.created,m.supersededBy,m.revision,m.subject,m.layer,m.archived";
const readLayer = (value: NodeSqlite.SQLOutputValue | undefined): MemoryLayer => {
  if (value === "episodic" || value === "semantic" || value === "procedural" || value === "profile")
    return value;
  throw new Error("Invalid stored memory layer.");
};
const record = (r: Row) => ({
  id: String(r.id),
  text: String(r.text),
  kind: r.kind === "semantic" ? ("semantic" as const) : ("episodic" as const),
  scope: String(r.scope),
  provenance: String(r.provenance),
  subject: String(r.subject),
  layer: readLayer(r.layer),
  confidence: Number(r.confidence),
  pinned: r.pinned === 1,
  created: Number(r.created),
  supersededBy: r.supersededBy === null ? null : String(r.supersededBy),
  revision: Number(r.revision),
  archived: r.archived === 1,
});
const limitOf = (n = 20) => (Number.isSafeInteger(n) ? Math.max(1, Math.min(n, 100)) : 20);
const match = (q: string) =>
  (q.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .slice(0, 32)
    .map((s) => `"${s}"`)
    .join(" OR ");
const clean = (s: string) => {
  const redacted = redact(s).trim();
  const text = containsSecretLike(redacted) ? "[redacted]" : redacted;
  if (!text || text.length > 65_536) throw new Error("Invalid memory field.");
  return text;
};
function vectorBytes(v: Float32Array) {
  if (!v.length || v.length > 4096 || !v.every(Number.isFinite))
    throw new Error("Invalid embedding.");
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}
function cosine(query: Float32Array, bytes: Uint8Array) {
  if (query.byteLength !== bytes.byteLength) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dot = 0,
    a = 0,
    b = 0;
  for (const [i, q] of query.entries()) {
    const v = view.getFloat32(i * 4, true);
    dot += q * v;
    a += q * q;
    b += v * v;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

export class MemoryStore {
  readonly #db: TessDatabase;
  readonly #ledger: HashChainLedger;
  readonly #key = NodeCrypto.randomBytes(32);
  constructor(db: TessDatabase) {
    this.#db = db;
    this.#ledger = new HashChainLedger(db);
  }

  remember(input: RememberInput) {
    const scope = clean(input.scope);
    const text = clean(input.text);
    const subject = input.subject ?? "unknown";
    const layer = input.layer ?? input.kind;
    if (!(["episodic", "semantic", "procedural", "profile"] as readonly string[]).includes(layer)) {
      throw new Error("Invalid memory layer.");
    }
    if (
      containsSecretLike(subject) ||
      (subject !== "owner" && subject !== "unknown" && !/^guest:[^\s:]+$/.test(subject))
    ) {
      throw new Error("Invalid memory subject.");
    }
    const id = NodeCrypto.randomUUID();
    if (
      input.expectedRevision !== undefined &&
      (!input.supersedes ||
        !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 1)
    ) {
      throw new Error("Invalid expected revision.");
    }
    this.#db.transaction(() => {
      if (input.supersedes) {
        const result = this.#db.sql
          .prepare(
            "UPDATE memories SET supersededBy=?,revision=revision+1 WHERE id=? AND scope=? AND subject=? AND supersededBy IS NULL AND (? IS NULL OR revision=?)",
          )
          .run(
            id,
            input.supersedes,
            scope,
            subject,
            input.expectedRevision ?? null,
            input.expectedRevision ?? null,
          );
        if (!result.changes) throw new Error("No current memory to supersede.");
      }
      this.#db.sql
        .prepare(
          "INSERT INTO memories(id,kind,text,scope,provenance,confidence,created,embedding,subject,layer) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.kind,
          text,
          scope,
          clean(input.provenance),
          input.confidence ?? 1,
          this.#db.now(),
          input.embedding && text === input.text ? vectorBytes(input.embedding) : null,
          subject,
          layer,
        );
      this.#ledger.append("remember", id);
    });
    return id;
  }

  list(
    scope: string,
    limit?: number,
    includeSuperseded = false,
    includeArchived = false,
    subject?: MemorySubject,
  ) {
    return this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE scope=? AND (? OR supersededBy IS NULL)
      AND (? OR archived=0) AND (? IS NULL OR subject=?)
      ORDER BY pinned DESC, created DESC, id LIMIT ?`)
      .all(
        scope,
        Number(includeSuperseded),
        Number(includeArchived),
        subject ?? null,
        subject ?? null,
        limitOf(limit),
      )
      .map(record);
  }

  listAll(
    limit?: number,
    includeSuperseded = false,
    includeArchived = false,
    subject?: MemorySubject,
  ) {
    return this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE (? OR supersededBy IS NULL)
      AND (? OR archived=0) AND (? IS NULL OR subject=?)
      ORDER BY pinned DESC, created DESC, id LIMIT ?`)
      .all(
        Number(includeSuperseded),
        Number(includeArchived),
        subject ?? null,
        subject ?? null,
        limitOf(limit),
      )
      .map(record);
  }

  /** Full inspectable export, including archived rows and superseded history. */
  exportAll(input?: { readonly subject?: MemorySubject; readonly limit?: number }) {
    const limit = Math.max(1, Math.min(input?.limit ?? 10_000, 10_000));
    return this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE (? IS NULL OR subject=?)
      ORDER BY created ASC, m.rowid LIMIT ?`)
      .all(input?.subject ?? null, input?.subject ?? null, limit)
      .map(record);
  }

  locate(id: string) {
    const row = this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE id=? LIMIT 1`)
      .get(id);
    return row === undefined ? null : record(row);
  }

  recall(input: {
    scope: string;
    query: string;
    embedding?: Float32Array;
    limit?: number;
    includeSuperseded?: boolean;
    subject?: MemorySubject;
  }) {
    return this.#recallScoped(input.scope, input);
  }

  recallAll(input: {
    query: string;
    embedding?: Float32Array;
    limit?: number;
    includeSuperseded?: boolean;
    subject?: MemorySubject;
  }) {
    return this.#recallScoped(null, input);
  }

  #recallScoped(
    scope: string | null,
    input: {
      query: string;
      embedding?: Float32Array;
      limit?: number;
      includeSuperseded?: boolean;
      subject?: MemorySubject;
    },
  ) {
    const where = `${scope === null ? "1=1" : "m.scope=?"} AND m.archived=0 ${input.subject === undefined ? "" : "AND m.subject=?"} ${input.includeSuperseded ? "" : "AND m.supersededBy IS NULL"}`;
    const scopeArgs = [
      ...(scope === null ? [] : [scope]),
      ...(input.subject === undefined ? [] : [input.subject]),
    ];
    const query = match(input.query);
    const scores = new Map<string, number>();
    const fuse = (ids: string[]) =>
      ids.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i)));
    if (query) {
      fuse(
        this.#db.sql
          .prepare(`SELECT m.id FROM memory_fts JOIN memories m ON m.rowid=memory_fts.rowid
        WHERE memory_fts MATCH ? AND ${where} ORDER BY rank,m.id LIMIT 250`)
          .all(query, ...scopeArgs)
          .map((r) => String(r.id)),
      );
    }
    if (input.embedding) {
      vectorBytes(input.embedding);
      const candidates: { id: string; score: number }[] = [];
      for (const r of this.#db.sql
        .prepare(`SELECT m.id,embedding FROM memories m WHERE ${where} AND embedding IS NOT NULL`)
        .iterate(...scopeArgs)) {
        if (!(r.embedding instanceof Uint8Array)) continue;
        const score = cosine(input.embedding, r.embedding);
        if (score > 0) candidates.push({ id: String(r.id), score });
      }
      fuse(
        candidates
          .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
          .slice(0, 250)
          .map((r) => r.id),
      );
    }
    const now = this.#db.now();
    return this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...scores.keys()]))
      .map(record)
      .map((memory) => {
        const ageDays = Math.max(0, now - memory.created) / 86_400_000;
        const weight =
          1 + Number(memory.pinned) * 0.2 + 0.1 / (1 + ageDays / 30) + memory.confidence * 0.05;
        return { memory, score: (scores.get(memory.id) ?? 0) * weight };
      })
      .sort((a, b) => b.score - a.score || a.memory.id.localeCompare(b.memory.id))
      .slice(0, limitOf(input.limit))
      .map((r) => r.memory);
  }

  edit(scope: string, id: string, text: string) {
    this.#db.transaction(() => {
      if (
        !this.#db.sql
          .prepare(
            "UPDATE memories SET text=?,embedding=NULL,revision=revision+1 WHERE id=? AND scope=?",
          )
          .run(clean(text), id, scope).changes
      )
        throw new Error("Unknown memory.");
      this.#ledger.append("edit", id);
    });
  }

  correct(input: {
    scope: string;
    id: string;
    text: string;
    provenance: string;
    expectedRevision: number;
  }) {
    const row = this.#db.sql
      .prepare(`SELECT ${columns} FROM memories m WHERE id=? AND scope=? AND supersededBy IS NULL`)
      .get(input.id, input.scope);
    if (!row) throw new Error("Unknown current memory.");
    const subject = String(row.subject);
    if (subject !== "owner" && subject !== "unknown" && !/^guest:[^\s:]+$/.test(subject))
      throw new Error("Invalid memory subject.");
    const typedSubject: MemorySubject =
      subject === "owner" || subject === "unknown" ? subject : `guest:${subject.slice(6)}`;
    return this.remember({
      text: input.text,
      provenance: input.provenance,
      scope: input.scope,
      kind: row.kind === "episodic" ? "episodic" : "semantic",
      layer: readLayer(row.layer),
      subject: typedSubject,
      supersedes: input.id,
      expectedRevision: input.expectedRevision,
    });
  }

  pin(scope: string, id: string, pinned: boolean) {
    this.#db.transaction(() => {
      if (
        !this.#db.sql
          .prepare("UPDATE memories SET pinned=?,revision=revision+1 WHERE id=? AND scope=?")
          .run(Number(pinned), id, scope).changes
      )
        throw new Error("Unknown memory.");
      this.#ledger.append("pin", id);
    });
  }

  forget(
    scope: string | null,
    selector: ForgetSelector,
    phase: { phase: "preview" } | { phase: "confirm"; token: string },
    principal = "",
    onDeleted?: (ids: readonly string[]) => void,
  ) {
    const result = this.#db.transaction(() => {
      const selected = (() => {
        if ("all" in selector) {
          return this.#db.sql.prepare("SELECT id,text,revision FROM memories ORDER BY id").all();
        }
        if ("id" in selector) {
          return scope === null
            ? this.#db.sql
                .prepare("SELECT id,text,revision FROM memories WHERE id=?")
                .all(selector.id)
            : this.#db.sql
                .prepare("SELECT id,text,revision FROM memories WHERE id=? AND scope=?")
                .all(selector.id, scope);
        }
        if (!match(selector.query)) return [];
        return scope === null
          ? this.#db.sql
              .prepare(`SELECT m.id,m.text,m.revision FROM memory_fts JOIN memories m ON memory_fts.rowid=m.rowid
          WHERE memory_fts MATCH ? ORDER BY m.id LIMIT 101`)
              .all(match(selector.query))
          : this.#db.sql
              .prepare(`SELECT m.id,m.text,m.revision FROM memory_fts JOIN memories m ON memory_fts.rowid=m.rowid
          WHERE memory_fts MATCH ? AND m.scope=? ORDER BY m.id LIMIT 101`)
              .all(match(selector.query), scope);
      })();
      const hasMindMeta =
        this.#db.sql
          .prepare(
            "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='mind_memory_meta'",
          )
          .get()?.present === 1;
      const selectedRows = new Map(selected.map((r) => [String(r.id), r]));
      if (!("all" in selector) && hasMindMeta && selectedRows.size > 0)
        for (const r of this.#db.sql
          .prepare(
            `SELECT m.id,m.text,m.revision FROM mind_memory_meta mm
             JOIN mind_memory_meta same ON same.message_id = mm.message_id
               AND same.session_id IS mm.session_id
             JOIN memories m ON m.id = same.memory_id
             WHERE mm.memory_id IN (SELECT value FROM json_each(?)) AND mm.message_id IS NOT NULL
               AND (? IS NULL OR m.scope = ?)`,
          )
          .all(JSON.stringify([...selectedRows.keys()]), scope, scope))
          selectedRows.set(String(r.id), r);
      const expanded = [...selectedRows.values()];
      if (expanded.length > 100 && !("all" in selector))
        throw new Error("Narrow the forget query to 100 memories.");
      const ids = new Set(expanded.map((r) => String(r.id)));
      let changes: Row[] = [];
      for (;;) {
        const input = JSON.stringify([...ids]);
        const history = this.#db.sql
          .prepare(`SELECT id,supersededBy FROM memories
          WHERE id IN (SELECT value FROM json_each(?)) OR supersededBy IN (SELECT value FROM json_each(?))`)
          .all(input, input);
        changes =
          "all" in selector
            ? this.#db.sql.prepare("SELECT * FROM dream_changes ORDER BY id").all()
            : this.#db.sql
                .prepare(`SELECT DISTINCT c.* FROM dream_changes c WHERE
              c.target_id IN (SELECT value FROM json_each(?)) OR
              c.result_id IN (SELECT value FROM json_each(?)) OR
              EXISTS (SELECT 1 FROM json_each(c.sources) s WHERE
                json_extract(s.value,'$.id') IN (SELECT value FROM json_each(?))) ORDER BY c.id`)
                .all(input, input, input);
        const before = ids.size;
        for (const version of history) {
          ids.add(String(version.id));
          if (version.supersededBy !== null && version.supersededBy !== undefined)
            ids.add(String(version.supersededBy));
        }
        for (const change of changes) {
          if (change.result_id !== null && change.result_id !== undefined)
            ids.add(String(change.result_id));
        }
        if (ids.size > 100 && !("all" in selector))
          throw new Error("Narrow the forget query to 100 memories including dream descendants.");
        if (ids.size === before) break;
      }
      const idsJson = JSON.stringify([...ids]);
      const rows = this.#db.sql
        .prepare(
          "SELECT id,text,revision FROM memories WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
        )
        .all(idsJson);
      const aliases = this.#db.sql
        .prepare(
          "SELECT * FROM memory_aliases WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY id",
        )
        .all(idsJson);
      const rules = this.#db.sql
        .prepare(
          "SELECT * FROM memory_never_say WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY id",
        )
        .all(idsJson);
      const token = NodeCrypto.createHmac("sha256", this.#key)
        .update(
          JSON.stringify([
            scope,
            principal,
            selector,
            rows.map((r) => [r.id, r.revision]),
            changes,
            aliases,
            rules,
          ]),
        )
        .digest("hex");
      if (phase.phase === "preview") {
        return {
          phase: "preview" as const,
          token,
          count: rows.length,
          matches: rows
            .slice(0, 20)
            .map((r) => ({ id: String(r.id), snippet: String(r.text).slice(0, 160) })),
        };
      }
      if ((!rows.length && !changes.length) || phase.token !== token)
        throw new Error("Preview again before confirming.");
      this.#db.sql
        .prepare(
          "UPDATE memories SET supersededBy=NULL,revision=revision+1 WHERE supersededBy IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))",
        )
        .run(idsJson, idsJson);
      this.#db.sql
        .prepare("DELETE FROM dream_changes WHERE id IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(changes.map((change) => change.id)));
      this.#db.sql
        .prepare("DELETE FROM memory_aliases WHERE source_id IN (SELECT value FROM json_each(?))")
        .run(idsJson);
      this.#db.sql
        .prepare("DELETE FROM memory_never_say WHERE source_id IN (SELECT value FROM json_each(?))")
        .run(idsJson);
      this.#db.sql
        .prepare(`DELETE FROM memory_context_cache WHERE EXISTS (
          SELECT 1 FROM json_each(memory_context_cache.sources) source
          WHERE json_extract(source.value,'$.id') IN (SELECT value FROM json_each(?)))`)
        .run(idsJson);
      this.#db.sql.exec(
        "DELETE FROM dream_runs WHERE NOT EXISTS (SELECT 1 FROM dream_changes WHERE dream_id=dream_runs.id)",
      );
      this.#db.sql
        .prepare("DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?))")
        .run(idsJson);
      this.#ledger.append("forget", idsJson, rows.length);
      // Derived mind rows cite these ids; the caller prunes them, since only it knows the stores.
      onDeleted?.(rows.map((row) => String(row.id)));
      return { phase: "confirm" as const, deleted: rows.length };
    });
    // No checkpoint here: it can be blocked by a reader, and a throw between the commit and the
    // caller's prune would strand derived rows for memories that are already gone. Callers
    // checkpoint once the pruned state is written.
    return result;
  }

  /** Incident erasure removes raw memory and derived rows by time/text token, then physically reclaims pages. */
  eraseIncident(input: {
    incidentId: string;
    tokens?: readonly string[];
    from?: number;
    to?: number;
    /** Rows another store traced to the incident, such as the mind's session-derived memories. */
    ids?: readonly string[];
  }) {
    const tokens = [
      ...new Set((input.tokens ?? []).map((token) => token.trim()).filter(Boolean)),
    ].slice(0, 24);
    const like = (token: string) => `%${token.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const result = this.#db.transaction(() => {
      const clauses: string[] = [];
      const args: (string | number)[] = [];
      if (input.from !== undefined) {
        clauses.push("created>=?");
        args.push(input.from);
      }
      if (input.to !== undefined) {
        clauses.push("created<=?");
        args.push(input.to);
      }
      for (const token of tokens) {
        clauses.push("text LIKE ? ESCAPE '\\'");
        args.push(like(token));
      }
      if (input.ids !== undefined && input.ids.length > 0) {
        clauses.push("id IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify(input.ids));
      }
      if (clauses.length === 0) throw new Error("Incident erasure needs a time range or token.");
      const rows = this.#db.sql
        .prepare(`SELECT id FROM memories WHERE ${clauses.join(" OR ")} LIMIT 1000`)
        .all(...args);
      const ids = rows.map((row) => String(row.id));
      const idsJson = JSON.stringify(ids);
      if (ids.length > 0) {
        this.#db.sql
          .prepare("DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?))")
          .run(idsJson);
        this.#db.sql
          .prepare("DELETE FROM memory_aliases WHERE source_id IN (SELECT value FROM json_each(?))")
          .run(idsJson);
        this.#db.sql
          .prepare(
            "DELETE FROM memory_never_say WHERE source_id IN (SELECT value FROM json_each(?))",
          )
          .run(idsJson);
      }
      // A derived row citing both erased and kept sources is dropped: partial redaction cannot prove
      // which surviving clause still carries the erased incident.
      for (const token of tokens) {
        const pattern = like(token);
        this.#db.sql
          .prepare(
            "DELETE FROM dream_changes WHERE text LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\' OR sources LIKE ? ESCAPE '\\'",
          )
          .run(pattern, pattern, pattern);
        this.#db.sql
          .prepare(
            "DELETE FROM memory_context_cache WHERE text LIKE ? ESCAPE '\\' OR sources LIKE ? ESCAPE '\\'",
          )
          .run(pattern, pattern);
      }
      if (input.from !== undefined || input.to !== undefined) {
        this.#db.sql
          .prepare("DELETE FROM memory_context_cache WHERE created BETWEEN ? AND ?")
          .run(input.from ?? 0, input.to ?? Number.MAX_SAFE_INTEGER);
      }
      this.#db.sql.exec(
        "DELETE FROM dream_runs WHERE NOT EXISTS (SELECT 1 FROM dream_changes WHERE dream_id=dream_runs.id)",
      );
      // Older pre-split databases can carry a mind_events table with raw event payloads. Scrub it in
      // place when present; the table is legacy and no live service reads it.
      if (
        this.#db.sql
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mind_events'")
          .get()
      ) {
        this.#db.sql.exec("DELETE FROM mind_events");
      }
      this.#ledger.append("erase", input.incidentId, ids.length);
      return { deleted: ids.length, ids };
    });
    // FTS deletion is trigger-driven; optimize, reclaim pages, and checkpoint so secure_delete zeroes
    // are not left behind in the WAL.
    this.#db.sql.exec("INSERT INTO memory_fts(memory_fts) VALUES('optimize')");
    this.#db.sql.exec("PRAGMA incremental_vacuum");
    this.#db.checkpoint();
    return result;
  }
}
