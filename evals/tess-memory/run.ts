// oxlint-disable effecttsgo/node-builtin-import -- standalone eval harness runs outside Effect services.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  budgetContextSources,
  DreamJournal,
  MemoryStore,
  PersonalMemoryStore,
  planDream,
  TessDatabase,
  type MemorySubject,
} from "../../packages/tess-kernel/src/index.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    iterations: { type: "string", default: "200" },
    noise: { type: "string", default: "200" },
  },
});
const iterations = Number(values.iterations);
const noise = Number(values.noise);
if (!Number.isSafeInteger(iterations) || iterations < 20) {
  throw new Error("Use --iterations <20 or more>.");
}
if (!Number.isSafeInteger(noise) || noise < 0) {
  throw new Error("Use --noise <0 or more>.");
}

interface EvalCase {
  readonly id: string;
  readonly suite: "longmemeval" | "locomo" | "prefeval" | "isolation" | "reference" | "correction";
  readonly query: string;
  readonly expected: string;
  readonly forbidden?: string;
}

const cases: ReadonlyArray<EvalCase> = [
  {
    id: "immediate-correction-hides-old-value",
    suite: "correction",
    query: "What is Krish's favorite beverage?",
    expected: "coffee",
    forbidden: "tea",
  },
  {
    id: "multi-session-project-recall",
    suite: "longmemeval",
    query: "Where does the Tess runtime kernel live?",
    expected: "T3 Code",
  },
  {
    id: "changing-preference-latest-wins",
    suite: "prefeval",
    query: "Which editor does Krish use?",
    expected: "Cursor",
    forbidden: "VS Code",
  },
  {
    id: "preference-reflection",
    suite: "prefeval",
    query: "How should Tess handle changing preferences?",
    expected: "newest dated evidence",
  },
  {
    id: "vague-alias-reference",
    suite: "reference",
    query: "Lira",
    expected: "VERITY planner state",
  },
  {
    id: "guest-owner-isolation",
    suite: "isolation",
    query: "Which editor is used?",
    expected: "Cursor",
    forbidden: "Emacs",
  },
  {
    id: "episodic-decision-recall",
    suite: "locomo",
    query: "What did Krish decide about Tess memory?",
    expected: "inspectable",
  },
] as const;

const scope = "project";
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-memory-eval-"));
const db = new TessDatabase(dir);
const store = new MemoryStore(db);
const personal = new PersonalMemoryStore(db);
const journal = new DreamJournal(db);
const now = db.now();
const day = 86_400_000;

const remember = (
  text: string,
  input?: {
    readonly kind?: "semantic" | "episodic";
    readonly layer?: "semantic" | "episodic" | "procedural" | "profile";
    readonly subject?: MemorySubject;
    readonly createdDaysAgo?: number;
  },
) => {
  const id = store.remember({
    text,
    kind: input?.kind ?? "semantic",
    layer: input?.layer ?? "semantic",
    scope,
    provenance: "synthetic-eval",
    subject: input?.subject ?? "owner",
  });
  if (input?.createdDaysAgo !== undefined) {
    db.sql
      .prepare("UPDATE memories SET created=? WHERE id=?")
      .run(now - input.createdDaysAgo * day, id);
  }
  return id;
};

remember("Krish's Tess runtime kernel lives in the T3 Code project", { layer: "profile" });
remember("Krish's editor is VS Code", {
  layer: "profile",
  createdDaysAgo: 8,
});
remember("Krish's editor is Cursor", {
  kind: "episodic",
  layer: "episodic",
  createdDaysAgo: 2,
});
remember("Decision: Tess memory must stay inspectable and reversible", {
  kind: "episodic",
  layer: "episodic",
  createdDaysAgo: 4,
});
remember("Lira means project:study-command-center", { createdDaysAgo: 3 });
remember("project:study-command-center stores VERITY planner state", { createdDaysAgo: 3 });
remember("Ava's editor is Emacs", { subject: "guest:ava", createdDaysAgo: 2 });
const correctedSource = remember("Krish's favorite beverage is tea", { layer: "profile" });
const currentRevision = store.locate(correctedSource)?.revision;
if (currentRevision === undefined) throw new Error("Synthetic correction source missing.");
store.correct({
  scope,
  id: correctedSource,
  expectedRevision: currentRevision,
  text: "Krish's favorite beverage is coffee",
  provenance: "synthetic-correction",
});
for (let index = 0; index < noise; index += 1) {
  remember(`Filler note ${index} zqxvplm`, { createdDaysAgo: 31 + (index % 20) });
}

const aliasesFor = (subject: MemorySubject) =>
  personal
    .listAliases()
    .filter((alias) => alias.subject === subject && alias.scope === scope)
    .map((alias) => ({ phrase: alias.phrase, entityId: alias.entityId }));

const retrieve = (query: string, subject: MemorySubject = "owner") => {
  const aliases = aliasesFor(subject);
  const expansions = aliases
    .filter((alias) => query.toLocaleLowerCase("en-US").includes(alias.phrase))
    .map((alias) => alias.entityId);
  return store.recall({
    scope,
    query: [query, ...expansions].join(" "),
    limit: 5,
    subject,
  });
};

const scoreCases = () =>
  cases.map((testCase) => {
    const hits = retrieve(testCase.query);
    const text = hits
      .map((hit) => hit.text)
      .join("\n")
      .toLocaleLowerCase("en-US");
    const expected = text.includes(testCase.expected.toLocaleLowerCase("en-US"));
    const forbidden =
      testCase.forbidden !== undefined &&
      text.includes(testCase.forbidden.toLocaleLowerCase("en-US"));
    return {
      id: testCase.id,
      suite: testCase.suite,
      score: expected ? (forbidden ? 0.5 : 1) : 0,
      expected,
      forbidden,
      hitCount: hits.length,
    };
  });

const summarize = (rows: ReturnType<typeof scoreCases>) => ({
  overall: rows.reduce((sum, row) => sum + row.score, 0) / rows.length,
  bySuite: Object.fromEntries(
    [...new Set(rows.map((row) => row.suite))].map((suite) => {
      const suiteRows = rows.filter((row) => row.suite === suite);
      return [suite, suiteRows.reduce((sum, row) => sum + row.score, 0) / suiteRows.length];
    }),
  ),
  cases: rows,
});

const measureLatency = () => {
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const testCase = cases[index % cases.length];
    if (!testCase) continue;
    const started = performance.now();
    retrieve(testCase.query);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) =>
    samples[Math.min(samples.length - 1, Math.ceil(p * samples.length) - 1)] ?? 0;
  return { iterations: samples.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
};

const beforeRows = scoreCases();
const beforeLatency = measureLatency();
const before = { ...summarize(beforeRows), latency: beforeLatency };

const proposals = planDream({
  memories: store.listAll(1000, true, true),
  aliases: personal.listAliases(),
  now,
});
const dreamId = journal.propose("synthetic-eval-dream", proposals);
if (dreamId === null) throw new Error("Synthetic eval dream produced no proposals");
for (const change of journal
  .list(dreamId)
  .changes.toSorted((a, b) => Number(a.targetId !== null) - Number(b.targetId !== null))) {
  journal.accept(change.id);
}

const afterRows = scoreCases();
const afterLatency = measureLatency();
const after = { ...summarize(afterRows), latency: afterLatency };
const retrievalTexts = cases.flatMap((testCase) => retrieve(testCase.query).map((hit) => hit.text));
const budgeted = budgetContextSources(
  retrievalTexts.map((text, index) => ({
    name: `memory-${index}`,
    text,
    priority: 1,
    budget: 350,
  })),
  350,
);
const result = {
  fixture: "synthetic-only; no user data paths are read",
  corpus: { seedMemories: 9, noiseMemories: noise },
  dreamId,
  acceptedChanges: journal.list(dreamId).changes.filter((change) => change.status === "accepted")
    .length,
  before,
  after,
  voiceContextBudget: {
    capBytes: 350,
    usedBytes: budgeted.usedBytes,
    withinBudget: budgeted.usedBytes <= 350,
  },
};
const json = `${JSON.stringify(result, null, 2)}\n`;
if (values.out) {
  NodeFS.mkdirSync(NodePath.dirname(values.out), { recursive: true });
  NodeFS.writeFileSync(values.out, json);
}
process.stdout.write(json);
db.close();
NodeFS.rmSync(dir, { recursive: true, force: true });
