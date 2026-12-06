// @effect-diagnostics nodeBuiltinImport:off - synchronous kernel hashing cannot yield Effect values.
import * as NodeCrypto from "node:crypto";

import { redact } from "../memory/redact.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema } from "./schema.ts";

export interface SkillEvidence {
  readonly id: string;
  readonly outcome: "success" | "failure";
  readonly note: string;
  readonly source: string;
  readonly at: number;
}

export interface Skill {
  readonly id: string;
  readonly name: string;
  readonly subject: MemorySubject;
  readonly trigger: string;
  readonly steps: readonly string[];
  readonly status: "candidate" | "active" | "retired";
  readonly version: number;
  readonly successes: number;
  readonly failures: number;
  readonly evidence: readonly SkillEvidence[];
}

/** Successes needed before a candidate becomes active; failures are always kept beside them. */
export const SKILL_ACTIVATION_SUCCESSES = 2;

/**
 * Voyager-style procedural memory: a skill is a named trigger plus steps, promoted from solved
 * tasks. Unlike a plain playbook it keeps its failures next to its successes, and it only
 * becomes active once it has worked more than once and has worked more often than it failed.
 */
export class SkillLibrary {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  promote(input: {
    readonly name: string;
    readonly subject: MemorySubject;
    readonly trigger: string;
    readonly steps: readonly string[];
    readonly outcome: "success" | "failure";
    readonly note: string;
    readonly source: string;
  }): { readonly skill: Skill; readonly created: boolean; readonly evidenceId: string } {
    const name = redact(input.name.trim()).slice(0, 80);
    const steps = input.steps
      .map((s) => redact(s.trim()).slice(0, 200))
      .filter(Boolean)
      .slice(0, 12);
    if (!name || steps.length === 0) throw new Error("A skill needs a name and steps.");
    const now = this.#db.now();
    const existing = this.#db.sql
      .prepare("SELECT id FROM mind_skills WHERE subject=? AND name=?")
      .get(input.subject, name);
    let id = existing ? String(existing.id) : NodeCrypto.randomUUID();
    if (!existing) {
      this.#db.sql
        .prepare(
          "INSERT INTO mind_skills(id,name,subject,trigger,steps,status,created,updated) VALUES(?,?,?,?,?,'candidate',?,?)",
        )
        .run(
          id,
          name,
          input.subject,
          redact(input.trigger).slice(0, 200),
          JSON.stringify(steps),
          now,
          now,
        );
    } else if (input.outcome === "success") {
      // A later success may refine the steps; the version records that it changed.
      const current = this.get(id)!;
      if (JSON.stringify(current.steps) !== JSON.stringify(steps))
        this.#db.sql
          .prepare("UPDATE mind_skills SET steps=?, version=version+1, updated=? WHERE id=?")
          .run(JSON.stringify(steps), now, id);
    }
    const evidenceId = NodeCrypto.randomUUID();
    this.#db.sql
      .prepare(
        "INSERT INTO mind_skill_evidence(id,skill_id,outcome,note,source,at) VALUES(?,?,?,?,?,?)",
      )
      .run(evidenceId, id, input.outcome, redact(input.note).slice(0, 300), input.source, now);
    this.#refreshStatus(id);
    id = String(id);
    return { skill: this.get(id)!, created: !existing, evidenceId };
  }

  /** Reverses a `promote`: drops the evidence row, and the skill itself when nothing else supports it. */
  revertEvidence(evidenceId: string) {
    const ev = this.#db.sql
      .prepare("SELECT skill_id FROM mind_skill_evidence WHERE id=?")
      .get(evidenceId);
    if (!ev) return;
    this.#db.sql.prepare("DELETE FROM mind_skill_evidence WHERE id=?").run(evidenceId);
    const left = this.#db.sql
      .prepare("SELECT COUNT(*) AS n FROM mind_skill_evidence WHERE skill_id=?")
      .get(String(ev.skill_id));
    if (Number(left?.n ?? 0) === 0)
      this.#db.sql.prepare("DELETE FROM mind_skills WHERE id=?").run(String(ev.skill_id));
    else this.#refreshStatus(String(ev.skill_id));
  }

  #refreshStatus(id: string) {
    const skill = this.get(id);
    if (!skill || skill.status === "retired") return;
    const active =
      skill.successes >= SKILL_ACTIVATION_SUCCESSES && skill.successes > skill.failures * 2;
    this.#db.sql
      .prepare("UPDATE mind_skills SET status=?, updated=? WHERE id=?")
      .run(active ? "active" : "candidate", this.#db.now(), id);
  }

  retire(id: string) {
    this.#db.sql.prepare("UPDATE mind_skills SET status='retired' WHERE id=?").run(id);
  }

  get(id: string): Skill | null {
    const r = this.#db.sql.prepare("SELECT * FROM mind_skills WHERE id=?").get(id);
    if (!r) return null;
    const evidence = this.#db.sql
      .prepare("SELECT * FROM mind_skill_evidence WHERE skill_id=? ORDER BY at DESC LIMIT 40")
      .all(id)
      .map((e) => ({
        id: String(e.id),
        outcome: String(e.outcome) as "success" | "failure",
        note: String(e.note),
        source: String(e.source),
        at: Number(e.at),
      }));
    return {
      id: String(r.id),
      name: String(r.name),
      subject: String(r.subject) as MemorySubject,
      trigger: String(r.trigger),
      steps: JSON.parse(String(r.steps)) as string[],
      status: String(r.status) as Skill["status"],
      version: Number(r.version),
      successes: evidence.filter((e) => e.outcome === "success").length,
      failures: evidence.filter((e) => e.outcome === "failure").length,
      evidence,
    };
  }

  list(subject: MemorySubject, status?: Skill["status"]): Skill[] {
    return this.#db.sql
      .prepare(
        "SELECT id FROM mind_skills WHERE subject=? AND (? IS NULL OR status=?) ORDER BY updated DESC LIMIT 200",
      )
      .all(subject, status ?? null, status ?? null)
      .map((r) => this.get(String(r.id))!)
      .filter(Boolean);
  }

  /** Active skills whose trigger or name shares words with the request. */
  match(text: string, subject: MemorySubject, limit = 3): Skill[] {
    const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
    if (words.size === 0) return [];
    return this.list(subject, "active")
      .map((skill) => {
        const target = `${skill.name} ${skill.trigger}`.toLowerCase();
        let hits = 0;
        for (const w of words) if (target.includes(w)) hits++;
        return { skill, hits };
      })
      .filter((s) => s.hits >= 2 || (s.hits >= 1 && words.size <= 3))
      .toSorted((a, b) => b.hits - a.hits)
      .slice(0, limit)
      .map((s) => s.skill);
  }
}
