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
import {
  DEFAULT_RETRIEVAL_SETTINGS,
  contentWords,
  redact,
} from "../../packages/tess-kernel/src/index.ts";
import {
  PRIVATE_ROOT,
  loadRealThreadIndex,
  mindProbe,
  summarize,
  type SealedSet,
} from "./lib/realThreads.ts";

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
  const index = await loadRealThreadIndex(values.sealed!, values.embedder!);
  try {
    const probes = index.set.probes;
    const before = probes.map((p) => {
      const t = performance.now();
      const query = searchText(p.text, []);
      const got = query
        ? index.memory.recallAll({ query, limit: 100, subject: "owner" }).slice(0, 4)
        : [];
      const threads = got.map((g) => index.threadOf.get(g.id));
      return {
        hit: threads.includes(p.thread),
        included: got.length,
        offThread: threads.filter((x) => x !== p.thread).length,
        bytes: got.reduce((n, g) => n + Buffer.byteLength(g.text), 0),
        ms: performance.now() - t,
        reasons: {},
      };
    });
    const summary: Record<string, ReturnType<typeof summarize>> = {
      "before (keyword, top 4)": summarize(before),
    };
    for (const [mode, policy] of [
      ["fts", "voice"],
      ["hybrid", "voice"],
      ["hybrid", "chat"],
    ] as const) {
      if (mode === "hybrid" && !index.embedder) continue;
      const results = [];
      for (const p of probes)
        results.push(
          await mindProbe(index, p, {
            mode: policy,
            retrieval: { ...DEFAULT_RETRIEVAL_SETTINGS, mode },
          }),
        );
      summary[`after (mind ${mode}, ${policy} policy)`] = summarize(results);
    }
    console.table(
      Object.fromEntries(Object.entries(summary).map(([k, { reasons: _r, ...v }]) => [k, v])),
    );
    NodeFS.mkdirSync(values.out!, { recursive: true, mode: 0o700 });
    const file = `${values.out}/real-threads-${Date.now()}.json`;
    NodeFS.writeFileSync(
      file,
      JSON.stringify(
        { probes: probes.length, memories: index.set.memories.length, summary },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    console.error(`wrote ${file}`);
  } finally {
    index.close();
  }
}

if (positionals[0] === "seal") seal();
else if (positionals[0] === "run") await run();
else throw new Error("usage: real-threads.ts seal|run");
