// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
import * as NodeCrypto from "node:crypto";
import { HashChainLedger, sha256 } from "../ledger/HashChainLedger.ts";
import { redact } from "../memory/redact.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";

const defaults = {
  constitution:
    "Be useful, candid, and discreet. Say when uncertain. Challenge a mistaken premise instead of flattering the owner.",
  dials: { warmth: 0.7, directness: 0.8, dryWit: 0.4, brevity: 0.8, voiceMode: "conversational" },
  policy: {
    read: "allow",
    local_reversible: "confirm_until_20_clean",
    outward: "confirm_per_scope",
    sensitive: "confirm_with_identity",
    never_auto: "draft_only",
  },
};
export interface Genome {
  constitution: string;
  dials: typeof defaults.dials;
  policy: typeof defaults.policy;
  preferences: { scope: string; key: string; value: string }[];
}
export interface Proposal {
  id: string;
  scope: string;
  key: string;
  value: string;
  expires: number;
}
const day = 86_400_000;
const field = (s: string) => {
  const text = redact(s).trim();
  if (!text || text.length > 4096) throw new Error("Invalid preference field.");
  return text;
};

// The host retains this capability; it is never a serializable tool argument.
export function createOwnerCapability() {
  return Symbol("Tess owner");
}

export class GenomeStore {
  readonly #db: TessDatabase;
  readonly #owner: symbol;
  readonly #ledger: HashChainLedger;
  readonly #now: () => number;
  constructor(db: TessDatabase, owner: symbol, now = db.now) {
    if (typeof owner !== "symbol") throw new Error("Missing owner capability.");
    this.#db = db;
    this.#owner = owner;
    this.#now = now;
    this.#ledger = new HashChainLedger(db);
    db.transaction(() => {
      if (!db.sql.prepare("SELECT 1 FROM genome_head").get())
        this.#save({ ...defaults, preferences: [] });
    });
  }

  #save(genome: Genome) {
    const body = JSON.stringify(genome);
    const hash = sha256(body);
    this.#db.sql.prepare("INSERT OR IGNORE INTO genomes VALUES(?,?)").run(hash, body);
    this.#db.sql
      .prepare(
        "INSERT INTO genome_head VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET hash=excluded.hash",
      )
      .run(hash);
    return hash;
  }

  current(): { genomeGeneration: string; genome: Genome } {
    const row = this.#db.sql
      .prepare("SELECT hash,body FROM genome_head JOIN genomes USING(hash)")
      .get();
    if (!row || sha256(String(row.body)) !== row.hash)
      throw new Error("Invalid genome generation.");
    return { genomeGeneration: row.hash, genome: JSON.parse(String(row.body)) as Genome };
  }

  observe(signal: { id: string; thread: string; scope: string; key: string; value: string }) {
    const scope = field(signal.scope);
    const preference = JSON.stringify([field(signal.key), field(signal.value)]);
    const now = this.#now();
    return this.#db.transaction(() => {
      const id = sha256(signal.id);
      if (
        !this.#db.sql
          .prepare(
            "INSERT OR IGNORE INTO observations(id,scope,preference,thread,created) VALUES(?,?,?,?,?)",
          )
          .run(id, scope, preference, sha256(signal.thread), now).changes
      )
        return;
      this.#ledger.append("observe", id);
      const enough = this.#db.sql
        .prepare(
          "SELECT 1 FROM observations WHERE scope=? AND preference=? AND consumed=0 GROUP BY scope HAVING count(*)>=3 AND count(DISTINCT thread)>=2",
        )
        .get(scope, preference);
      if (!enough) return;
      this.#expire(now);
      this.#db.sql
        .prepare("UPDATE observations SET consumed=1 WHERE scope=? AND preference=?")
        .run(scope, preference);
      const proposal = NodeCrypto.randomUUID();
      if (
        this.current().genome.preferences.some(
          (p) => p.scope === scope && JSON.stringify([p.key, p.value]) === preference,
        )
      )
        return;
      if (
        this.#db.sql
          .prepare("INSERT OR IGNORE INTO proposals VALUES(?,?,?,?,'open')")
          .run(proposal, scope, preference, now + 21 * day).changes
      )
        this.#ledger.append("propose", proposal);
    });
  }

  #expire(now: number) {
    this.#db.sql
      .prepare("UPDATE proposals SET status='expired' WHERE status='open' AND expires<=?")
      .run(now);
  }

  inbox(scope?: string): Proposal[] {
    return this.#db.sql
      .prepare(
        "SELECT * FROM proposals WHERE status='open' AND expires>? AND (? IS NULL OR scope=?) ORDER BY expires,id",
      )
      .all(this.#now(), scope ?? null, scope ?? null)
      .map((r) => {
        const [key, value] = JSON.parse(String(r.preference)) as [string, string];
        return { id: String(r.id), scope: String(r.scope), key, value, expires: Number(r.expires) };
      });
  }

  #requireOwner(actor: unknown) {
    if (actor !== this.#owner) throw new Error("Owner approval required.");
  }

  #decide(id: string, status: "ratified" | "dismissed") {
    const r = this.#db.sql
      .prepare(
        "UPDATE proposals SET status=? WHERE id=? AND status='open' AND expires>? RETURNING scope,preference",
      )
      .get(status, id, this.#now());
    if (!r) throw new Error("Proposal is no longer open.");
    return r;
  }

  ratifyProposal(actor: unknown, id: string) {
    this.#requireOwner(actor);
    return this.#db.transaction(() => {
      const r = this.#decide(id, "ratified");
      const [key, value] = JSON.parse(String(r.preference)) as [string, string];
      const genome = this.current().genome;
      genome.preferences = genome.preferences.filter((p) => p.scope !== r.scope || p.key !== key);
      genome.preferences.push({ scope: String(r.scope), key, value });
      genome.preferences.sort((a, b) =>
        Buffer.compare(
          Buffer.from(JSON.stringify([a.scope, a.key])),
          Buffer.from(JSON.stringify([b.scope, b.key])),
        ),
      );
      const hash = this.#save(genome);
      this.#ledger.append("ratify", `${id}:${hash}`);
      return hash;
    });
  }

  dismissProposal(actor: unknown, id: string) {
    this.#requireOwner(actor);
    this.#db.transaction(() => {
      this.#decide(id, "dismissed");
      this.#ledger.append("dismiss", id);
    });
  }

  rollback(actor: unknown, hash: string) {
    this.#requireOwner(actor);
    this.#db.transaction(() => {
      if (!this.#db.sql.prepare("SELECT 1 FROM genomes WHERE hash=?").get(hash))
        throw new Error("Unknown generation.");
      this.#db.sql.prepare("UPDATE genome_head SET hash=?").run(hash);
      this.#ledger.append("rollback", hash);
    });
  }
}
