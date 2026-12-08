// @effect-diagnostics nodeBuiltinImport:off - synchronous kernel hashing cannot yield Effect values.
import * as NodeCrypto from "node:crypto";

import { containsSecretLike, redact } from "../memory/redact.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import {
  PREFERENCE_FACETS,
  preferenceRelevance,
  scopesByWords,
  type StatedPreference,
} from "./Preferences.ts";
import { ensureMindSchema, isSubject } from "./schema.ts";

export const TRAIT_FACETS = [
  "preference",
  "answer_style",
  "rhythm",
  "vocabulary",
  "annoyance",
  "constraint",
  "relationship",
] as const;
export type TraitFacet = (typeof TRAIT_FACETS)[number];

export interface Trait {
  readonly id: string;
  readonly facet: TraitFacet;
  readonly key: string;
  readonly statement: string;
  readonly subject: MemorySubject;
  readonly confidence: number;
  readonly evidence: readonly string[];
  readonly status: "inferred" | "confirmed" | "rejected" | "superseded";
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly revision: number;
  readonly supersedes: string | null;
}

const traitRow = (r: Record<string, unknown>): Trait => ({
  id: String(r.id),
  facet: String(r.facet) as TraitFacet,
  key: String(r.key),
  statement: String(r.statement),
  subject: String(r.subject) as MemorySubject,
  confidence: Number(r.confidence),
  evidence: JSON.parse(String(r.evidence)) as string[],
  status: String(r.status) as Trait["status"],
  firstSeen: Number(r.first_seen),
  lastSeen: Number(r.last_seen),
  revision: Number(r.revision),
  supersedes: r.supersedes === null || r.supersedes === undefined ? null : String(r.supersedes),
});

// Relationship facts are never inferred: a wrong one is worse than none (personalization §6.3).
const NEVER_INFERRED: ReadonlySet<TraitFacet> = new Set(["relationship"]);
const HALF_LIFE_DAYS = 90;

export interface RelevantPreference {
  readonly trait: Trait;
  readonly relevance: number;
}

const cosine = (a: Float32Array, bytes: Uint8Array) => {
  const b = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  if (b.length !== a.length) return null;
  let s = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? s / Math.sqrt(na * nb) : null;
};

export interface ObserveResult {
  readonly trait: Trait;
  readonly change: "created" | "reinforced" | "superseded" | "ignored";
  readonly previous: Trait | null;
}

/**
 * The living model of the owner. Every trait is an inference with evidence ids and a
 * confidence, rendered as "(inferred)" until the owner confirms it. Guests and unknown speakers
 * get their own rows and never feed the owner card.
 */
export class OwnerModel {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  observe(input: {
    readonly facet: TraitFacet;
    readonly key: string;
    readonly statement: string;
    readonly subject: MemorySubject;
    readonly evidence: readonly string[];
    readonly confidence: number;
    readonly explicit?: boolean;
  }): ObserveResult {
    if (!(TRAIT_FACETS as readonly string[]).includes(input.facet))
      throw new Error("Invalid trait facet.");
    if (!isSubject(input.subject)) throw new Error("Invalid trait subject.");
    if (input.evidence.length === 0) throw new Error("A trait needs evidence.");
    if (containsSecretLike(input.key) || containsSecretLike(input.statement))
      throw new Error("A trait may not contain a secret.");
    const key = normKey(input.key);
    const statement = redact(input.statement.trim()).slice(0, 240);
    if (!key || !statement) throw new Error("A trait needs a key and statement.");
    const now = this.#db.now();
    const current = this.#live(input.subject, input.facet, key);
    if (NEVER_INFERRED.has(input.facet) && !input.explicit) {
      if (current) return { trait: current, change: "ignored", previous: null };
      throw new Error(`${input.facet} traits are never inferred.`);
    }
    const confidence = Math.max(0, Math.min(1, input.confidence));
    if (current && sameStatement(current.statement, statement)) {
      // Independent evidence combines as a noisy-OR; repeated ids do not count twice.
      const fresh = input.evidence.filter((e) => !current.evidence.includes(e));
      const combined =
        fresh.length === 0 ? current.confidence : 1 - (1 - current.confidence) * (1 - confidence);
      this.#db.sql
        .prepare(
          "UPDATE mind_traits SET confidence=?, evidence=?, last_seen=?, revision=revision+1 WHERE id=?",
        )
        .run(combined, JSON.stringify([...current.evidence, ...fresh].slice(-30)), now, current.id);
      return { trait: this.get(current.id)!, change: "reinforced", previous: current };
    }
    // A confirmed trait is only replaced by explicit owner evidence, never by inference.
    if (current?.status === "confirmed" && !input.explicit)
      return { trait: current, change: "ignored", previous: null };
    const id = NodeCrypto.randomUUID();
    if (current)
      this.#db.sql
        .prepare(
          "UPDATE mind_traits SET status='superseded', revision=revision+1 WHERE id=? AND revision=?",
        )
        .run(current.id, current.revision);
    this.#db.sql
      .prepare(
        "INSERT INTO mind_traits(id,facet,key,statement,subject,confidence,evidence,status,first_seen,last_seen,supersedes) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        input.facet,
        key,
        statement,
        input.subject,
        confidence,
        JSON.stringify(input.evidence.slice(0, 30)),
        input.explicit ? "confirmed" : "inferred",
        now,
        now,
        current?.id ?? null,
      );
    return {
      trait: this.get(id)!,
      change: current ? "superseded" : "created",
      previous: current,
    };
  }

  /**
   * A stated preference, dislike or constraint. A new kind for the same object retires the old
   * one, so "I like X" then "I don't like X" leaves only the newer.
   */
  observePreference(input: {
    readonly preference: StatedPreference;
    readonly subject: MemorySubject;
    readonly evidence: readonly string[];
    readonly confidence: number;
  }): ObserveResult {
    const { preference } = input;
    const key = normKey(preference.key);
    const others: Trait[] = [];
    let confirmedConflict: Trait | null = null;
    for (const facet of PREFERENCE_FACETS) {
      if (facet === preference.facet) continue;
      const other = this.#live(input.subject, facet, key);
      if (!other) continue;
      if (other.status === "confirmed") confirmedConflict = other;
      else others.push(other);
    }
    if (confirmedConflict) return { trait: confirmedConflict, change: "ignored", previous: null };
    this.#db.sql.exec("SAVEPOINT owner_observe_preference");
    try {
      const result = this.observe({
        facet: preference.facet,
        // The raw key, so observe's secret guard sees it before normKey can rewrite ":" or "=".
        key: preference.key,
        statement: preference.statement,
        subject: input.subject,
        evidence: input.evidence,
        confidence: input.confidence,
      });
      if (result.change === "ignored") {
        this.#db.sql.exec("RELEASE owner_observe_preference");
        return result;
      }
      let retired: Trait | null = null;
      for (const other of others) {
        this.#db.sql
          .prepare("UPDATE mind_traits SET status='superseded', revision=revision+1 WHERE id=?")
          .run(other.id);
        retired = other;
      }
      if (retired && result.change === "created")
        this.#db.sql
          .prepare("UPDATE mind_traits SET supersedes=? WHERE id=?")
          .run(retired.id, result.trait.id);
      this.#db.sql.exec("RELEASE owner_observe_preference");
      return retired && result.change === "created"
        ? { trait: this.get(result.trait.id)!, change: "superseded", previous: retired }
        : result;
    } catch (error) {
      this.#db.sql.exec("ROLLBACK TO owner_observe_preference");
      this.#db.sql.exec("RELEASE owner_observe_preference");
      throw error;
    }
  }

  /** Where a preference applies, and its embedding; set after the embedder runs. */
  setScope(traitId: string, scopes: readonly string[], embedding?: Float32Array) {
    if (embedding && (!embedding.length || !embedding.every(Number.isFinite)))
      throw new Error("Invalid embedding.");
    this.#db.sql
      .prepare("UPDATE mind_traits SET scope=?, embedding=COALESCE(?, embedding) WHERE id=?")
      .run(
        JSON.stringify(scopes),
        embedding
          ? Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength)
          : null,
        traitId,
      );
  }

  /** Live preferences with no scope yet (inferred by a dream rather than stated in a turn). */
  unscopedPreferences(limit = 64): { id: string; statement: string }[] {
    return this.#db.sql
      .prepare(
        `SELECT id, statement FROM mind_traits WHERE scope IS NULL AND status IN ('inferred','confirmed')
         AND facet IN (SELECT value FROM json_each(?)) ORDER BY last_seen DESC LIMIT ?`,
      )
      .all(JSON.stringify(PREFERENCE_FACETS), limit)
      .map((r) => ({ id: String(r.id), statement: String(r.statement) }));
  }

  /** Live preferences ranked by how much they bear on this turn, whether or not it names them. */
  relevantPreferences(input: {
    readonly subject: MemorySubject;
    readonly query: string;
    readonly queryScopes: readonly string[];
    readonly queryEmbedding?: Float32Array | undefined;
    readonly limit: number;
    readonly minWeight?: number;
  }): RelevantPreference[] {
    const now = this.#db.now();
    return this.#db.sql
      .prepare(
        `SELECT * FROM mind_traits WHERE subject=? AND status IN ('inferred','confirmed')
         AND facet IN (SELECT value FROM json_each(?)) ORDER BY last_seen DESC LIMIT 500`,
      )
      .all(input.subject, JSON.stringify(PREFERENCE_FACETS))
      .map((r) => {
        const trait = traitRow(r);
        const storedScopes = r.scope ? (JSON.parse(String(r.scope)) as string[]) : [];
        const scopes = [...new Set([...storedScopes, ...scopesByWords(trait.statement)])];
        const c =
          input.queryEmbedding && r.embedding instanceof Uint8Array
            ? cosine(input.queryEmbedding, r.embedding)
            : null;
        const relevance = preferenceRelevance({
          queryScopes: input.queryScopes,
          preferenceScopes: scopes,
          cosine: c,
          query: input.query,
          statement: trait.statement,
        });
        // Closeness breaks the many ties a shared scope leaves; only one fits a voice turn.
        const rank = relevance + 2 * (c ?? 0);
        return { trait, relevance, rank, weight: this.weight(trait, now) };
      })
      .filter((p) => p.weight >= (input.minWeight ?? 0.2))
      .toSorted((a, b) => b.rank - a.rank || b.trait.lastSeen - a.trait.lastSeen)
      .slice(0, input.limit)
      .map(({ trait, relevance }) => ({ trait, relevance }));
  }

  /** Reverses an `observe` that created or superseded a trait. */
  revert(traitId: string) {
    const trait = this.get(traitId);
    if (!trait) return;
    this.#db.sql.prepare("DELETE FROM mind_traits WHERE id=?").run(traitId);
    if (trait.supersedes)
      this.#db.sql
        .prepare(
          "UPDATE mind_traits SET status=CASE WHEN status='superseded' THEN 'inferred' ELSE status END, revision=revision+1 WHERE id=?",
        )
        .run(trait.supersedes);
  }

  setStatus(traitId: string, status: "confirmed" | "rejected", expectedRevision: number) {
    const r = this.#db.sql
      .prepare("UPDATE mind_traits SET status=?, revision=revision+1 WHERE id=? AND revision=?")
      .run(status, traitId, expectedRevision);
    if (!r.changes) throw new Error("Trait changed since it was read.");
    return this.get(traitId)!;
  }

  get(id: string): Trait | null {
    const r = this.#db.sql.prepare("SELECT * FROM mind_traits WHERE id=?").get(id);
    return r ? traitRow(r) : null;
  }

  #live(subject: MemorySubject, facet: TraitFacet, key: string): Trait | null {
    const r = this.#db.sql
      .prepare(
        "SELECT * FROM mind_traits WHERE subject=? AND facet=? AND key=? AND status IN ('inferred','confirmed')",
      )
      .get(subject, facet, key);
    return r ? traitRow(r) : null;
  }

  list(subject: MemorySubject, options: { readonly includeRetired?: boolean } = {}): Trait[] {
    return this.#db.sql
      .prepare(
        `SELECT * FROM mind_traits WHERE subject=? ${options.includeRetired ? "" : "AND status IN ('inferred','confirmed')"} ORDER BY last_seen DESC LIMIT 500`,
      )
      .all(subject)
      .map(traitRow);
  }

  /** Effective confidence: confirmed traits are 1; inferences decay without fresh evidence. */
  weight(trait: Trait, now = this.#db.now()) {
    if (trait.status === "confirmed") return 1;
    const ageDays = Math.max(0, now - trait.lastSeen) / 86_400_000;
    return trait.confidence * 0.5 ** (ageDays / HALF_LIFE_DAYS);
  }

  /** Byte-bounded card of the strongest owner traits. Inferences say so. */
  card(input: {
    readonly maxBytes: number;
    readonly minWeight?: number;
    readonly facets?: readonly TraitFacet[];
  }): { readonly text: string; readonly traitIds: readonly string[] } {
    const now = this.#db.now();
    const ranked = this.list("owner")
      .filter((t) => !input.facets || input.facets.includes(t.facet))
      .map((t) => ({ t, w: this.weight(t, now) }))
      .filter(({ w }) => w >= (input.minWeight ?? 0.35))
      .toSorted((a, b) => b.w - a.w || b.t.lastSeen - a.t.lastSeen);
    const lines: string[] = [];
    const ids: string[] = [];
    let used = 0;
    for (const { t } of ranked) {
      const line = `${t.statement}${t.status === "confirmed" ? "" : " (inferred)"}`;
      const bytes = Buffer.byteLength(line) + (lines.length ? 2 : 0);
      if (used + bytes > input.maxBytes) continue;
      lines.push(line);
      ids.push(t.id);
      used += bytes;
    }
    return { text: lines.join("; "), traitIds: ids };
  }

  /** Does the model predict this preference? Used by the personalization-accuracy eval. */
  predict(facet: TraitFacet, key: string): Trait | null {
    return this.#live("owner", facet, key);
  }
}

const normKey = (key: string) =>
  key
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .slice(0, 60);

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const sameStatement = (a: string, b: string) => norm(a) === norm(b);
