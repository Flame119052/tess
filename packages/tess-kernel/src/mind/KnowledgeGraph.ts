// @effect-diagnostics nodeBuiltinImport:off - synchronous kernel hashing cannot yield Effect values.
import * as NodeCrypto from "node:crypto";

import { redact } from "../memory/redact.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema, isSubject } from "./schema.ts";

export const ENTITY_KINDS = [
  "project",
  "person",
  "system",
  "tool",
  "place",
  "organization",
  "topic",
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface GraphEntity {
  readonly id: string;
  readonly kind: EntityKind;
  readonly name: string;
  readonly subject: MemorySubject;
  readonly summary: string;
}

export interface GraphFact {
  readonly id: string;
  readonly src: string;
  readonly rel: string;
  readonly dst: string;
  readonly fact: string;
  readonly subject: MemorySubject;
  readonly validFrom: number | null;
  readonly validTo: number | null;
  readonly recorded: number;
  readonly invalidated: number | null;
  readonly sources: readonly string[];
  readonly confidence: number;
}

export type ResolveResult =
  | { readonly status: "resolved"; readonly entity: GraphEntity; readonly via: "name" | "alias" }
  | { readonly status: "ambiguous"; readonly candidates: readonly GraphEntity[] }
  | { readonly status: "none" };

const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

const entityRow = (r: Record<string, unknown>): GraphEntity => ({
  id: String(r.id),
  kind: String(r.kind) as EntityKind,
  name: String(r.name),
  subject: String(r.subject) as MemorySubject,
  summary: String(r.summary),
});
const factRow = (r: Record<string, unknown>): GraphFact => ({
  id: String(r.id),
  src: String(r.src),
  rel: String(r.rel),
  dst: String(r.dst),
  fact: String(r.fact),
  subject: String(r.subject) as MemorySubject,
  validFrom: r.valid_from === null ? null : Number(r.valid_from),
  validTo: r.valid_to === null ? null : Number(r.valid_to),
  recorded: Number(r.recorded),
  invalidated: r.invalidated === null ? null : Number(r.invalidated),
  sources: JSON.parse(String(r.sources)) as string[],
  confidence: Number(r.confidence),
});

/**
 * A small bi-temporal knowledge graph (Graphiti-style): facts carry when they were true
 * (valid_from/valid_to) and when Tess learned or retired them (recorded/invalidated).
 * Nothing is deleted on contradiction; the older fact is closed and linked to its replacement.
 */
export class KnowledgeGraph {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  upsertEntity(input: {
    readonly kind: EntityKind;
    readonly name: string;
    readonly subject: MemorySubject;
    readonly summary?: string;
  }): { readonly entity: GraphEntity; readonly created: boolean } {
    if (!(ENTITY_KINDS as readonly string[]).includes(input.kind))
      throw new Error("Invalid entity kind.");
    if (!isSubject(input.subject)) throw new Error("Invalid entity subject.");
    const name = redact(input.name.trim()).slice(0, 120);
    if (!name || !slug(name)) throw new Error("Entity name is empty.");
    const existing = this.#db.sql
      .prepare(
        "SELECT * FROM mind_entities WHERE subject=? AND lower(name)=lower(?) AND archived=0 LIMIT 1",
      )
      .get(input.subject, name);
    const now = this.#db.now();
    if (existing) {
      if (input.summary && input.summary !== existing.summary)
        this.#db.sql
          .prepare("UPDATE mind_entities SET summary=?, updated=? WHERE id=?")
          .run(redact(input.summary).slice(0, 400), now, existing.id as string);
      return { entity: this.entity(String(existing.id))!, created: false };
    }
    let id = `${input.kind}:${slug(name)}`;
    if (this.#db.sql.prepare("SELECT 1 FROM mind_entities WHERE id=?").get(id))
      id = `${id}-${NodeCrypto.randomBytes(3).toString("hex")}`;
    this.#db.sql
      .prepare(
        "INSERT INTO mind_entities(id,kind,name,subject,summary,created,updated) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        id,
        input.kind,
        name,
        input.subject,
        redact(input.summary ?? "").slice(0, 400),
        now,
        now,
      );
    return { entity: this.entity(id)!, created: true };
  }

  entity(id: string): GraphEntity | null {
    const r = this.#db.sql.prepare("SELECT * FROM mind_entities WHERE id=?").get(id);
    return r ? entityRow(r) : null;
  }

  archiveEntity(id: string) {
    this.#db.sql.prepare("UPDATE mind_entities SET archived=1 WHERE id=?").run(id);
  }

  entities(subject: MemorySubject, limit = 200): GraphEntity[] {
    return this.#db.sql
      .prepare(
        "SELECT * FROM mind_entities WHERE subject=? AND archived=0 ORDER BY updated DESC LIMIT ?",
      )
      .all(subject, limit)
      .map(entityRow);
  }

  /**
   * Adds a fact. When `exclusive` is set, any current fact with the same source and relation
   * is closed at the new fact's valid time (a contradiction resolved by time, not deleted).
   */
  addFact(input: {
    readonly src: string;
    readonly rel: string;
    readonly dst: string;
    readonly fact: string;
    readonly subject: MemorySubject;
    readonly validFrom?: number | null;
    readonly sources: readonly string[];
    readonly confidence?: number;
    readonly exclusive?: boolean;
  }): { readonly fact: GraphFact; readonly invalidated: readonly string[] } {
    const src = this.entity(input.src);
    const dst = this.entity(input.dst);
    if (!src || !dst) throw new Error("Fact endpoints must exist.");
    if (src.subject !== input.subject || dst.subject !== input.subject)
      throw new Error("Fact subject must match both entities.");
    if (input.sources.length === 0) throw new Error("A fact needs at least one source.");
    const rel = slug(input.rel).replace(/-/g, "_") || "related_to";
    const id = NodeCrypto.randomUUID();
    const now = this.#db.now();
    const validFrom = input.validFrom ?? null;
    const invalidated: string[] = [];
    if (input.exclusive) {
      for (const old of this.#db.sql
        .prepare(
          "SELECT id, valid_from FROM mind_edges WHERE src=? AND rel=? AND subject=? AND invalidated IS NULL AND dst<>?",
        )
        .all(src.id, rel, input.subject, dst.id)) {
        // An older-valid fact arriving late must not close a newer one.
        if (validFrom !== null && old.valid_from !== null && Number(old.valid_from) > validFrom)
          continue;
        invalidated.push(String(old.id));
      }
      // A sibling fact that still names the closed value ("a nurse in Lisbon") is stale with it.
      const closedNames = invalidated.length
        ? (this.#db.sql
            .prepare(
              `SELECT DISTINCT e.name FROM mind_edges m JOIN mind_entities e ON e.id = m.dst
               WHERE m.id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(invalidated))
            .map((r) => String(r.name).toLowerCase()) as string[])
        : [];
      for (const sibling of closedNames.length
        ? this.#db.sql
            .prepare(
              "SELECT id, fact, valid_from FROM mind_edges WHERE src=? AND subject=? AND invalidated IS NULL AND rel<>?",
            )
            .all(src.id, input.subject, rel)
        : []) {
        const text = ` ${String(sibling.fact)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")} `;
        const newer =
          validFrom !== null &&
          sibling.valid_from !== null &&
          Number(sibling.valid_from) > validFrom;
        if (!newer && closedNames.some((name) => text.includes(` ${name} `)))
          invalidated.push(String(sibling.id));
      }
    }
    const duplicate = this.#db.sql
      .prepare(
        "SELECT id FROM mind_edges WHERE src=? AND rel=? AND dst=? AND subject=? AND invalidated IS NULL",
      )
      .get(src.id, rel, dst.id, input.subject);
    if (duplicate) {
      return { fact: this.fact(String(duplicate.id))!, invalidated: [] };
    }
    this.#db.sql
      .prepare(
        "INSERT INTO mind_edges(id,src,rel,dst,subject,fact,valid_from,valid_to,recorded,sources,confidence) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        src.id,
        rel,
        dst.id,
        input.subject,
        redact(input.fact).slice(0, 300),
        validFrom,
        null,
        now,
        JSON.stringify(input.sources.slice(0, 20)),
        Math.max(0, Math.min(1, input.confidence ?? 0.8)),
      );
    for (const oldId of invalidated)
      this.#db.sql
        .prepare(
          "UPDATE mind_edges SET invalidated=?, invalidated_by=?, valid_to=COALESCE(valid_to, ?) WHERE id=?",
        )
        .run(now, id, validFrom ?? now, oldId);
    return { fact: this.fact(id)!, invalidated };
  }

  /** Reverses `addFact`: removes the fact and reopens anything it closed. */
  revertFact(id: string) {
    this.#db.sql
      .prepare(
        "UPDATE mind_edges SET invalidated=NULL, invalidated_by=NULL, valid_to=NULL WHERE invalidated_by=?",
      )
      .run(id);
    this.#db.sql.prepare("DELETE FROM mind_edges WHERE id=?").run(id);
  }

  fact(id: string): GraphFact | null {
    const r = this.#db.sql.prepare("SELECT * FROM mind_edges WHERE id=?").get(id);
    return r ? factRow(r) : null;
  }

  /** Facts about an entity, current by default or as they stood at `asOf`. */
  factsAbout(
    entityId: string,
    options: { readonly asOf?: number; readonly includeHistory?: boolean } = {},
  ): GraphFact[] {
    const rows = this.#db.sql
      .prepare(
        "SELECT * FROM mind_edges WHERE (src=? OR dst=?) ORDER BY COALESCE(valid_from, recorded) DESC LIMIT 200",
      )
      .all(entityId, entityId)
      .map(factRow);
    if (options.includeHistory) return rows;
    if (options.asOf !== undefined) {
      const t = options.asOf;
      return rows.filter(
        (f) => (f.validFrom === null || f.validFrom <= t) && (f.validTo === null || f.validTo > t),
      );
    }
    return rows.filter((f) => f.invalidated === null);
  }

  /** Exact name or alias match, scoped to one subject. Ambiguity is reported, never guessed. */
  resolve(phrase: string, subject: MemorySubject): ResolveResult {
    const exact = this.#resolveExact(phrase.trim().toLowerCase(), subject);
    if (exact.status !== "none") return exact;
    // "the dashboard" and an alias "dashboard" are the same reference; "my" stays significant.
    const bare = phrase
      .trim()
      .toLowerCase()
      .replace(/^(the|that|this|our)\s+/, "");
    for (const variant of [bare, `the ${bare}`]) {
      const found = this.#resolveExact(variant, subject);
      if (found.status !== "none") return found;
    }
    return { status: "none" };
  }

  #resolveExact(p: string, subject: MemorySubject): ResolveResult {
    if (!p) return { status: "none" };
    const byName = this.#db.sql
      .prepare("SELECT * FROM mind_entities WHERE subject=? AND archived=0 AND lower(name)=?")
      .all(subject, p)
      .map(entityRow);
    if (byName.length === 1) return { status: "resolved", entity: byName[0]!, via: "name" };
    const aliasIds = this.#db.sql
      .prepare("SELECT DISTINCT entity_id FROM memory_aliases WHERE subject=? AND phrase=?")
      .all(subject, p)
      .map((r) => String(r.entity_id));
    const byAlias = aliasIds.flatMap((id) => {
      const e = this.entity(id);
      return e && e.subject === subject ? [e] : [];
    });
    const all = [...new Map([...byName, ...byAlias].map((e) => [e.id, e])).values()];
    if (all.length === 1)
      return { status: "resolved", entity: all[0]!, via: byName.length ? "name" : "alias" };
    if (all.length > 1) return { status: "ambiguous", candidates: all };
    return { status: "none" };
  }

  /** Entities whose name or alias appears in free text, longest phrases first. */
  mentionedIn(text: string, subject: MemorySubject, limit = 6): GraphEntity[] {
    const haystack = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
    const names = this.#db.sql
      .prepare(
        "SELECT id, lower(name) AS phrase FROM mind_entities WHERE subject=? AND archived=0 UNION SELECT entity_id AS id, phrase FROM memory_aliases WHERE subject=?",
      )
      .all(subject, subject)
      .map((r) => ({
        id: String(r.id),
        phrase: String(r.phrase)
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim(),
      }))
      .filter((r) => r.phrase.length >= 2)
      .toSorted((a, b) => b.phrase.length - a.phrase.length);
    const found = new Map<string, GraphEntity>();
    for (const n of names) {
      if (found.size >= limit) break;
      if (!haystack.includes(` ${n.phrase} `) || found.has(n.id)) continue;
      const entity = this.entity(n.id);
      if (entity && entity.subject === subject) found.set(entity.id, entity);
    }
    return [...found.values()];
  }

  stats(subject: MemorySubject) {
    const e = this.#db.sql
      .prepare("SELECT COUNT(*) AS n FROM mind_entities WHERE subject=? AND archived=0")
      .get(subject);
    const f = this.#db.sql
      .prepare(
        "SELECT SUM(invalidated IS NULL) AS live, SUM(invalidated IS NOT NULL) AS closed FROM mind_edges WHERE subject=?",
      )
      .get(subject);
    return {
      entities: Number(e?.n ?? 0),
      liveFacts: Number(f?.live ?? 0),
      closedFacts: Number(f?.closed ?? 0),
    };
  }
}
