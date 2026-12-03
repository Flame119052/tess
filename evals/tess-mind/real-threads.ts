// Real-thread recall, local only. `seal` turns a narrow read-only copy of Krish's typed messages
// into a scrubbed, owner-only eval file outside the repo; `run` scores the old keyword path and the
// mind's retrieval + context policy on it. Nothing here calls a model or the network.
// Usage: real-threads.ts seal --copy <threads.sqlite> | real-threads.ts run
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { searchText } from "../../apps/server/src/tess/TessContextService.ts";
import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  HybridRetriever,
  MemoryStore,
  TessDatabase,
  contentWords,
  planContext,
  redact,
  snippet,
  type ContextCandidate,
  type RetrievalMode,
} from "../../packages/tess-kernel/src/index.ts";
import { percentile } from "./lib/model.ts";

const { positionals, values } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    copy: { type: "string", default: "/Volumes/DellSSD/tess-eval-private/threads-narrow.sqlite" },
    sealed: {
      type: "string",
      default: "/Volumes/DellSSD/tess-eval-private/sealed/real-threads-v1.json",
    },
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-eval-private/results" },
  },
});

const PRIVATE_ROOT = "/Volumes/DellSSD/tess-eval-private";
const MAX_TEXT = 600;

/** Secrets via the kernel's redactor, then personal identifiers the redactor leaves alone. */
function scrub(text: string): string {
  return redact(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    .replace(/\/Users\/[^/\s]+/g, "~")
    .replace(/https?:\/\/\S+/g, "[url]")
    .slice(0, MAX_TEXT);
}

interface SealedSet {
  readonly version: 1;
  readonly createdAt: string;
  readonly memories: { id: string; thread: string; at: number; text: string }[];
  readonly probes: { id: string; thread: string; at: number; text: string }[];
}

function seal() {
  if (!values.copy!.startsWith(PRIVATE_ROOT) || !values.sealed!.startsWith(PRIVATE_ROOT))
    throw new Error(`Private data stays under ${PRIVATE_ROOT}.`);
  const db = new NodeSqlite.DatabaseSync(values.copy!, { readOnly: true });
  const rows = db
    .prepare(
      `SELECT m.message_id AS id, m.thread_id AS thread, m.created_at AS at, m.text AS text
       FROM messages m JOIN threads t ON t.thread_id = m.thread_id
       WHERE lower(t.title) NOT LIKE '%personali%' AND m.text IS NOT NULL
       ORDER BY m.thread_id, m.created_at`,
    )
    .all() as { id: string; thread: string; at: string; text: string }[];
  db.close();
  const byThread = new Map<string, typeof rows>();
  for (const r of rows) byThread.set(r.thread, [...(byThread.get(r.thread) ?? []), r]);
  const memories: SealedSet["memories"] = [];
  const probes: SealedSet["probes"] = [];
  const alias = new Map<string, string>();
  const anon = (thread: string) => {
    if (!alias.has(thread)) alias.set(thread, `t${alias.size + 1}`);
    return alias.get(thread)!;
  };
  for (const [thread, list] of byThread) {
    const usable = list.filter((r) => contentWords(r.text).size >= 3);
    // The last substantial message of a multi-message thread is the probe; the rest are memory.
    const probe = usable.length >= 3 ? usable.at(-1)! : null;
    for (const r of list) {
      if (r === probe) continue;
      memories.push({
        id: `m${memories.length + 1}`,
        thread: anon(thread),
        at: Date.parse(r.at),
        text: scrub(r.text),
      });
    }
    if (probe && contentWords(probe.text).size >= 5)
      probes.push({
        id: `p${probes.length + 1}`,
        thread: anon(thread),
        at: Date.parse(probe.at),
        text: scrub(probe.text),
      });
  }
  const set: SealedSet = { version: 1, createdAt: new Date().toISOString(), memories, probes };
  NodeFS.mkdirSync(NodePath.dirname(values.sealed!), { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(NodePath.dirname(values.sealed!), 0o700);
  const body = JSON.stringify(set);
  NodeFS.writeFileSync(values.sealed!, body, { mode: 0o600 });
  const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
  NodeFS.writeFileSync(`${values.sealed}.sha256`, `${digest}\n`, { mode: 0o600 });
  console.error(
    `sealed ${memories.length} memories, ${probes.length} probes, sha256 ${digest.slice(0, 16)}`,
  );
}

async function run() {
  const body = NodeFS.readFileSync(values.sealed!, "utf8");
  const expected = NodeFS.readFileSync(`${values.sealed}.sha256`, "utf8").trim();
  if (NodeCrypto.createHash("sha256").update(body).digest("hex") !== expected)
    throw new Error("Sealed set changed since it was sealed.");
  const set = JSON.parse(body) as SealedSet;
  const tmp = NodeFS.mkdtempSync(NodePath.join(PRIVATE_ROOT, "run-"));
  try {
    const db = new TessDatabase(tmp);
    db.sql.exec("PRAGMA synchronous=OFF");
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const threadOf = new Map<string, string>();
    const ids: string[] = [];
    for (const m of set.memories) {
      if (!m.text.trim()) continue;
      const id = memory.remember({
        text: m.text,
        kind: "episodic",
        scope: "tess/owner",
        provenance: m.thread,
        subject: "owner",
      });
      retriever.setMeta(id, { eventAt: m.at, sessionId: m.thread, source: "import" });
      threadOf.set(id, m.thread);
      ids.push(id);
    }
    const embedder = NodeFS.existsSync(`${values.embedder}/tokenizer.json`)
      ? await TessEmbedder.load(values.embedder!)
      : null;
    if (embedder) {
      const stored = ids.map((id) =>
        String(db.sql.prepare("SELECT text FROM memories WHERE id=?").get(id)?.text ?? ""),
      );
      const vectors = await embedder.embedPassages(stored);
      db.transaction(() => vectors.forEach((v, i) => retriever.setEmbedding(ids[i]!, v)));
    }

    type ArmResult = {
      hit: boolean;
      included: number;
      offThread: number;
      bytes: number;
      ms: number;
    };
    const arms: Record<string, (p: SealedSet["probes"][number]) => Promise<ArmResult>> = {
      "before (keyword, top 4)": async (p) => {
        const t = performance.now();
        const query = searchText(p.text, []);
        const got = query
          ? memory.recallAll({ query, limit: 100, subject: "owner" }).slice(0, 4)
          : [];
        const threads = got.map((g) => threadOf.get(g.id));
        return {
          hit: threads.includes(p.thread),
          included: got.length,
          offThread: threads.filter((x) => x !== p.thread).length,
          bytes: got.reduce((n, g) => n + Buffer.byteLength(g.text), 0),
          ms: performance.now() - t,
        };
      },
    };
    const reasons: Record<string, Record<string, number>> = {};
    for (const [mode, policy] of [
      ["fts", "voice"],
      ["hybrid", "voice"],
      ["hybrid", "chat"],
    ] as [RetrievalMode, "voice" | "chat"][]) {
      if (mode === "hybrid" && !embedder) continue;
      const armName = `after (mind ${mode}, ${policy} policy)`;
      arms[armName] = async (p) => {
        const t = performance.now();
        const queryEmbedding = mode === "hybrid" ? await embedder!.embedQuery(p.text) : undefined;
        const r = retriever.retrieve({
          query: p.text,
          queryEmbedding,
          subject: "owner",
          limit: 8,
          settings: { mode },
          now: p.at,
        });
        const candidates: ContextCandidate[] = r.memories.map((m) => ({
          slot: "memories",
          id: m.id,
          text: snippet(
            m.text,
            p.text,
            (policy === "voice"
              ? DEFAULT_CONTEXT_POLICY.slots.memories.voiceBytes
              : DEFAULT_CONTEXT_POLICY.slots.memories.textBytes) - 10,
          ),
          subject: "owner",
          relevance: m.relevance,
          observedAt: m.eventAt ?? m.created,
        }));
        const plan = planContext({
          mode: policy,
          turnSubject: "owner",
          isSessionStart: false,
          windowText: "",
          candidates,
          knobs: DEFAULT_CONTEXT_POLICY,
          now: p.at,
        });
        const tally = (reasons[armName] ??= {});
        for (const d of plan.decisions) tally[d.reason] = (tally[d.reason] ?? 0) + 1;
        tally.retrieved = (tally.retrieved ?? 0) + r.memories.length;
        const threads = plan.includedIds.map((id) => threadOf.get(id));
        return {
          hit: threads.includes(p.thread),
          included: plan.includedIds.length,
          offThread: threads.filter((x) => x !== p.thread).length,
          bytes: plan.bytes,
          ms: performance.now() - t,
        };
      };
    }
    const summary: Record<string, unknown> = {};
    for (const [name, arm] of Object.entries(arms)) {
      const rs: ArmResult[] = [];
      for (const p of set.probes) rs.push(await arm(p));
      const n = rs.length;
      summary[name] = {
        sameThreadHitRate: rs.filter((r) => r.hit).length / n,
        emptyRate: rs.filter((r) => r.included === 0).length / n,
        meanIncluded: rs.reduce((a, r) => a + r.included, 0) / n,
        offThreadPerTurn: rs.reduce((a, r) => a + r.offThread, 0) / n,
        meanBytes: Math.round(rs.reduce((a, r) => a + r.bytes, 0) / n),
        p50ms: Number(
          percentile(
            rs.map((r) => r.ms),
            50,
          ).toFixed(1),
        ),
        p95ms: Number(
          percentile(
            rs.map((r) => r.ms),
            95,
          ).toFixed(1),
        ),
      };
    }
    db.close();
    console.table(summary);
    console.table(reasons);
    NodeFS.mkdirSync(values.out!, { recursive: true, mode: 0o700 });
    const file = `${values.out}/real-threads-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    NodeFS.writeFileSync(
      file,
      JSON.stringify(
        { probes: set.probes.length, memories: set.memories.length, summary, reasons },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    console.error(`wrote ${file}`);
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

if (positionals[0] === "seal") seal();
else if (positionals[0] === "run") await run();
else throw new Error("usage: real-threads.ts seal|run");
