// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
// @effect-diagnostics globalDate:off - Formats persisted timestamps without reading the clock.
import * as NodeCrypto from "node:crypto";
import { HashChainLedger } from "../ledger/HashChainLedger.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { MemorySubject } from "./MemoryStore.ts";
import { containsSecretLike } from "./redact.ts";

const field = (value: string, max: number) => {
  const result = value.trim().replace(/\s+/g, " ");
  if (!result || result.length > max || containsSecretLike(result))
    throw new Error("Invalid personal memory field.");
  return result;
};

export class PersonalMemoryStore {
  readonly #db: TessDatabase;
  readonly #ledger: HashChainLedger;
  constructor(db: TessDatabase) {
    this.#db = db;
    this.#ledger = new HashChainLedger(db);
  }

  addAlias(input: {
    phrase: string;
    entityId: string;
    scope: string;
    subject: MemorySubject;
    sourceId: string;
  }) {
    const phrase = field(input.phrase, 240).toLocaleLowerCase("en-US");
    const entityId = field(input.entityId, 240);
    const scope = field(input.scope, 300);
    const id = NodeCrypto.randomUUID();
    this.#db.transaction(() => {
      if (
        !this.#db.sql
          .prepare(
            "SELECT 1 FROM memories WHERE id=? AND subject=? AND scope=? AND supersededBy IS NULL AND archived=0",
          )
          .get(input.sourceId, input.subject, scope)
      ) {
        throw new Error("Alias source is unavailable.");
      }
      this.#db.sql
        .prepare(
          "INSERT INTO memory_aliases(id,phrase,entity_id,scope,subject,source_id,created) VALUES(?,?,?,?,?,?,?)",
        )
        .run(id, phrase, entityId, scope, input.subject, input.sourceId, this.#db.now());
      this.#ledger.append("observe", id);
    });
    return id;
  }

  resolveAlias(input: { phrase: string; scope: string; subject: MemorySubject }) {
    return this.#db.sql
      .prepare(`SELECT a.id,a.entity_id,a.source_id FROM memory_aliases a
      JOIN memories m ON m.id=a.source_id AND m.subject=a.subject AND m.scope=a.scope AND m.supersededBy IS NULL AND m.archived=0
      WHERE a.phrase=? AND a.scope=? AND a.subject=? ORDER BY a.entity_id`)
      .all(
        field(input.phrase, 240).toLocaleLowerCase("en-US"),
        field(input.scope, 300),
        input.subject,
      )
      .map((row) => ({
        id: String(row.id),
        entityId: String(row.entity_id),
        sourceId: String(row.source_id),
      }));
  }

  listAliases() {
    return this.#db.sql
      .prepare(`SELECT a.id,a.phrase,a.entity_id,a.scope,a.subject,a.source_id,a.created
      FROM memory_aliases a JOIN memories m ON m.id=a.source_id AND m.subject=a.subject AND m.scope=a.scope AND m.supersededBy IS NULL AND m.archived=0
      ORDER BY a.created,a.id`)
      .all()
      .map((row) => ({
        id: String(row.id),
        phrase: String(row.phrase),
        entityId: String(row.entity_id),
        scope: String(row.scope),
        subject: String(row.subject),
        sourceId: String(row.source_id),
        created: Number(row.created),
      }));
  }

  removeAlias(id: string) {
    this.#db.transaction(() => {
      if (!this.#db.sql.prepare("DELETE FROM memory_aliases WHERE id=?").run(id).changes)
        throw new Error("Unknown alias.");
      this.#ledger.append("forget", id);
    });
  }

  addNeverSay(input: { phrase: string; sourceId: string }) {
    const phrase = field(input.phrase, 500);
    const id = NodeCrypto.randomUUID();
    this.#db.transaction(() => {
      const source = this.#db.sql
        .prepare(
          "SELECT text FROM memories WHERE id=? AND subject='owner' AND supersededBy IS NULL",
        )
        .get(input.sourceId);
      const text = String(source?.text ?? "").toLocaleLowerCase("en-US");
      if (
        !source ||
        !/\b(?:never|do not|don't)\s+(?:say|mention)\b/i.test(text) ||
        !text.includes(phrase.toLocaleLowerCase("en-US"))
      ) {
        throw new Error("Owner evidence is required.");
      }
      this.#db.sql
        .prepare("INSERT INTO memory_never_say(id,phrase,source_id,created) VALUES(?,?,?,?)")
        .run(id, phrase, input.sourceId, this.#db.now());
      this.#ledger.append("observe", id);
    });
    return id;
  }

  listNeverSay() {
    return this.#db.sql
      .prepare(`SELECT n.id,n.phrase,n.source_id,n.created FROM memory_never_say n
      JOIN memories m ON m.id=n.source_id AND m.subject='owner' AND m.supersededBy IS NULL ORDER BY n.created,n.id`)
      .all()
      .map((row) => ({
        id: String(row.id),
        phrase: String(row.phrase),
        sourceId: String(row.source_id),
        created: Number(row.created),
      }));
  }

  removeNeverSay(id: string) {
    this.#db.transaction(() => {
      if (!this.#db.sql.prepare("DELETE FROM memory_never_say WHERE id=?").run(id).changes)
        throw new Error("Unknown rule.");
      this.#ledger.append("forget", id);
    });
  }

  profileCard(maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid profile budget.");
    const rows = this.#db.sql
      .prepare(`SELECT id,text,created FROM memories WHERE subject='owner'
      AND layer='profile' AND supersededBy IS NULL AND archived=0 ORDER BY pinned DESC,created DESC,id LIMIT 100`)
      .all();
    const lines: string[] = [];
    const forbidden = this.listNeverSay().map((rule) => rule.phrase.toLocaleLowerCase("en-US"));
    let bytes = 0;
    for (const row of rows) {
      if (forbidden.some((phrase) => String(row.text).toLocaleLowerCase("en-US").includes(phrase)))
        continue;
      const line = `${new Date(Number(row.created)).toISOString().slice(0, 10)}: ${String(row.text)}`;
      const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
      if (bytes + size > maxBytes) continue;
      lines.push(line);
      bytes += size;
    }
    return { text: lines.join("\n"), bytes };
  }
}
