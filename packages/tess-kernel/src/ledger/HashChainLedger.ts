// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
import * as NodeCrypto from "node:crypto";
import type { TessDatabase } from "../storage/TessDatabase.ts";

export const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const root = "0".repeat(64);
const actions = [
  "remember",
  "edit",
  "pin",
  "forget",
  "erase",
  "observe",
  "propose",
  "ratify",
  "dismiss",
  "rollback",
  "profile_update",
  "profile_reset",
] as const;
type Action = (typeof actions)[number];

export class HashChainLedger {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    this.#db = db;
  }

  // Each mutation and its receipt must commit in the same writer transaction.
  append(action: Action, subject: string, count = 1) {
    if (!this.#db.sql.isTransaction || !actions.includes(action) || !Number.isSafeInteger(count)) {
      throw new Error("Invalid ledger mutation.");
    }
    const last = this.#db.sql
      .prepare("SELECT hash FROM audit_ledger ORDER BY seq DESC LIMIT 1")
      .get();
    const fields = [
      NodeCrypto.randomUUID(),
      this.#db.now(),
      action,
      sha256(subject),
      count,
      String(last?.hash ?? root),
    ] as const;
    this.#db.sql
      .prepare(
        "INSERT INTO audit_ledger(id,at,action,subjectHash,count,previous,hash) VALUES(?,?,?,?,?,?,?)",
      )
      .run(...fields, sha256(JSON.stringify(fields)));
  }

  verifyChain(expectedHead?: string) {
    let previous = root;
    let seq = 0;
    for (const row of this.#db.sql.prepare("SELECT * FROM audit_ledger ORDER BY seq").iterate()) {
      const hash = sha256(
        JSON.stringify([row.id, row.at, row.action, row.subjectHash, row.count, previous]),
      );
      if (row.seq !== ++seq || row.previous !== previous || row.hash !== hash) return false;
      previous = hash;
    }
    return expectedHead === undefined || previous === expectedHead;
  }
}
