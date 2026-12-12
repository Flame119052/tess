// oxlint-disable effecttsgo/node-builtin-import -- verify the SQLite and WAL bytes independently of the kernel.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { DreamJournal } from "./dream/DreamJournal.ts";
import { DreamControl } from "./dream/DreamControl.ts";
import { PersonalMemoryStore } from "./memory/PersonalMemoryStore.ts";
import {
  budgetContextSources,
  ContextAssembler,
  createOwnerCapability,
  fileOverlaps,
  fleetDigest,
  GenomeStore,
  HashChainLedger,
  MemoryStore,
  ProfileStore,
  renderIdentityFiles,
  rollingHistory,
  planDream,
  parseDreamModelProposals,
  TessDatabase,
} from "./index.ts";

let dir: string, db: TessDatabase, store: MemoryStore;
beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-kernel-"));
  db = new TessDatabase(dir);
  store = new MemoryStore(db);
});
afterEach(() => {
  db.close();
  NodeFS.rmSync(dir, { recursive: true });
});
const base = { kind: "semantic" as const, scope: "project", provenance: "thread" };
const recall = (query: string) => store.recall({ scope: base.scope, query });

it("does not store secret-shaped guest identifiers or conversational secrets", () => {
  expect(() =>
    store.remember({ ...base, text: "guest note", subject: "guest:sk-proj-syntheticKey12345" }),
  ).toThrow("Invalid memory subject");
  const id = store.remember({ ...base, text: "my password is syntheticSecret123" });
  expect(store.locate(id)?.text).toBe("[redacted]");
});

it("keeps aliases in their source scope and omits archived profile lines", () => {
  const personal = new PersonalMemoryStore(db);
  const source = store.remember({
    ...base,
    subject: "owner",
    layer: "profile",
    text: "beta means project:one",
  });
  expect(() =>
    personal.addAlias({
      phrase: "beta",
      entityId: "project:one",
      scope: "other",
      subject: "owner",
      sourceId: source,
    }),
  ).toThrow("Alias source is unavailable");
  personal.addAlias({
    phrase: "beta",
    entityId: "project:one",
    scope: "project",
    subject: "owner",
    sourceId: source,
  });
  expect(
    personal.resolveAlias({ phrase: "beta", scope: "project", subject: "owner" }),
  ).toHaveLength(1);
  db.sql.prepare("UPDATE memories SET archived=1 WHERE id=?").run(source);
  expect(personal.resolveAlias({ phrase: "beta", scope: "project", subject: "owner" })).toEqual([]);
  expect(personal.listAliases()).toEqual([]);
  expect(personal.profileCard(600).text).toBe("");
});

it("keeps dream evidence inside its scope and labels model interpretations", () => {
  const left = store.remember({ ...base, subject: "owner", text: "Krish's editor is Cursor" });
  const right = store.remember({
    ...base,
    subject: "owner",
    scope: "other",
    text: "Krish's editor is Vim",
  });
  const journal = new DreamJournal(db);
  expect(() =>
    journal.propose("synthetic", [
      {
        scope: "project",
        subject: "owner",
        text: "A claim",
        reason: "test",
        sourceIds: [left, right],
      },
    ]),
  ).toThrow("Dream evidence is unavailable");
  const memories = store.listAll(20, false);
  expect(
    planDream({ memories, now: db.now() }).some(
      (proposal) => proposal.targetId === left || proposal.targetId === right,
    ),
  ).toBe(false);
  const common = {
    operation: "upsert_memory",
    scope: "project",
    subject: "owner",
    reason: "test",
    sourceIds: [left],
    layer: "profile",
  };
  const parsed = parseDreamModelProposals(
    JSON.stringify({
      proposals: [
        { ...common, text: "Krish's editor is Emacs" },
        { ...common, text: "editor is Cursor" },
        { ...common, text: "Inference: Krish may prefer Cursor" },
        { ...common, text: "Krish's editor is Cursor" },
        { ...common, text: "Krish's editor is Cursor", targetId: right },
        { ...common, text: "Krish's editor is Cursor", operation: "invalid" },
      ],
    }),
    memories,
  );
  expect(parsed.map((proposal) => [proposal.text, proposal.layer])).toEqual([
    ["Inference: Krish may prefer Cursor", "procedural"],
    ["Krish's editor is Cursor", "profile"],
  ]);
});

it("enforces dream idle, remote, concurrency, rate and daily input budgets", () => {
  let now = 1_800_000_000_000;
  const isolated = new TessDatabase(NodePath.join(dir, "control"), () => now);
  try {
    const control = new DreamControl(isolated);
    const settings = {
      ...control.get().settings,
      enabled: true,
      allowRemote: false,
      idleMs: 60_000,
      intervalMs: 60_000,
      dailyInputBytes: 1000,
      outputTokens: 64,
    };
    expect(control.get().settings.allowRemote).toBe(true);
    control.update(settings);
    const claim = {
      inputBytes: 600,
      model: "synthetic",
      remote: false,
      machineIdleMs: 60_000,
      sessionIdleMs: 60_000,
    };
    expect(() => control.claim({ ...claim, remote: true })).toThrow("Remote dreaming is disabled");
    expect(() => control.claim({ ...claim, machineIdleMs: 0 })).toThrow("Not idle");
    const reservation = control.claim(claim);
    expect(() => control.claim(claim)).toThrow("already running");
    control.finish(reservation.id, "completed");
    expect(() => control.claim(claim)).toThrow("rate limit");
    now += 60_000;
    expect(() => control.claim(claim)).toThrow("budget exhausted");
    now += 86_400_000;
    expect(control.claim(claim).outputTokens).toBe(64);
  } finally {
    isolated.close();
  }
});

it("keeps aliases subject-scoped and returns ambiguity instead of choosing", () => {
  const personal = new PersonalMemoryStore(db);
  const owner = store.remember({
    ...base,
    text: "project aliases; never mention private topic",
    subject: "owner",
  });
  const guest = store.remember({ ...base, text: "guest alias", subject: "guest:one" });
  personal.addAlias({
    phrase: "the system",
    entityId: "project:a",
    scope: "project",
    subject: "owner",
    sourceId: owner,
  });
  personal.addAlias({
    phrase: "the system",
    entityId: "project:b",
    scope: "project",
    subject: "owner",
    sourceId: owner,
  });
  personal.addAlias({
    phrase: "the system",
    entityId: "project:c",
    scope: "project",
    subject: "guest:one",
    sourceId: guest,
  });
  expect(
    personal
      .resolveAlias({ phrase: "The System", scope: "project", subject: "owner" })
      .map((alias) => alias.entityId),
  ).toEqual(["project:a", "project:b"]);
  expect(
    personal.resolveAlias({ phrase: "the system", scope: "project", subject: "unknown" }),
  ).toEqual([]);
  expect(() => personal.addNeverSay({ phrase: "private topic", sourceId: guest })).toThrow();
  personal.addNeverSay({ phrase: "private topic", sourceId: owner });
  const preview = store.forget(base.scope, { id: owner }, { phase: "preview" });
  if (preview.phase !== "preview") throw new Error("Expected preview");
  store.forget(base.scope, { id: owner }, { phase: "confirm", token: preview.token });
  expect(
    personal.resolveAlias({ phrase: "the system", scope: "project", subject: "owner" }),
  ).toEqual([]);
  expect(personal.listNeverSay()).toEqual([]);
  expect(
    personal.resolveAlias({ phrase: "the system", scope: "project", subject: "guest:one" }),
  ).toHaveLength(1);
});

it("builds a dated profile card solely from owner entries within its byte budget", () => {
  const personal = new PersonalMemoryStore(db);
  store.remember({ ...base, text: "prefers short answers", layer: "profile", subject: "owner" });
  store.remember({
    ...base,
    text: "guest likes long answers",
    layer: "profile",
    subject: "guest:one",
  });
  const card = personal.profileCard(100);
  expect(card.text).toMatch(/^\d{4}-\d{2}-\d{2}: prefers short answers$/);
  expect(card.bytes).toBe(Buffer.byteLength(card.text));
  expect(personal.profileCard(4).text).toBe("");
});

it("forgets dream descendants and journal text with a confirmation bound to the full impact", () => {
  const journal = new DreamJournal(db);
  const source = store.remember({ ...base, text: "private source canary", subject: "owner" });
  const dream = journal.propose("model", [
    {
      subject: "owner",
      scope: base.scope,
      text: "private derived canary",
      reason: "private journal canary",
      sourceIds: [source],
    },
  ]);
  if (dream === null) throw new Error("Expected dream");
  const derived = journal.accept(String(journal.list(dream).changes[0]?.id));
  const next = journal.propose("model", [
    {
      subject: "owner",
      scope: base.scope,
      text: "private second canary",
      reason: "derived",
      sourceIds: [derived],
    },
  ]);
  if (next === null) throw new Error("Expected dream");
  const second = journal.accept(String(journal.list(next).changes[0]?.id));
  const unrelated = store.remember({ ...base, text: "unrelated", subject: "owner" });
  const selector = { id: source };
  const preview = store.forget(base.scope, selector, { phase: "preview" });
  if (preview.phase !== "preview") throw new Error("Expected preview");
  expect(preview.count).toBe(3);
  expect(store.forget(base.scope, selector, { phase: "confirm", token: preview.token })).toEqual({
    phase: "confirm",
    deleted: 3,
  });
  expect(store.locate(derived)).toBeNull();
  expect(store.locate(second)).toBeNull();
  expect(store.locate(unrelated)).not.toBeNull();
  expect(() => journal.list(dream)).toThrow();
  db.checkpoint();
  expect(NodeFS.readFileSync(db.path).includes("private journal canary")).toBe(false);
});

it("invalidates a forget preview when a new dream references its source", () => {
  const source = store.remember({ ...base, text: "source", subject: "owner" });
  const preview = store.forget(base.scope, { id: source }, { phase: "preview" });
  if (preview.phase !== "preview") throw new Error("Expected preview");
  new DreamJournal(db).propose("model", [
    {
      subject: "owner",
      scope: base.scope,
      text: "proposal",
      reason: "reason",
      sourceIds: [source],
    },
  ]);
  expect(() =>
    store.forget(base.scope, { id: source }, { phase: "confirm", token: preview.token }),
  ).toThrow("Preview again");
  expect(store.locate(source)).not.toBeNull();
});

it("journals sourced dream changes and rolls them back without overwriting later edits", () => {
  const journal = new DreamJournal(db);
  const source = store.remember({ ...base, text: "prefers tea", subject: "owner" });
  const dream = journal.propose("synthetic-model", [
    {
      subject: "owner",
      scope: base.scope,
      text: "prefers green tea",
      reason: "newer preference",
      sourceIds: [source],
      targetId: source,
    },
  ]);
  if (dream === null) throw new Error("Expected dream");
  const change = journal.list(dream).changes[0];
  expect(change).toBeDefined();
  const result = journal.accept(String(change?.id));
  expect(store.locate(source)?.supersededBy).toBe(result);
  expect(store.locate(result)?.text).toBe("prefers green tea");
  journal.rollback(dream);
  expect(store.locate(source)?.supersededBy).toBeNull();
  expect(store.locate(result)).toBeNull();

  const second = journal.propose("synthetic-model", [
    {
      subject: "owner",
      scope: base.scope,
      text: "prefers coffee",
      reason: "new preference",
      sourceIds: [source],
    },
  ]);
  if (second === null) throw new Error("Expected dream");
  const secondChange = journal.list(second).changes[0];
  const secondResult = journal.accept(String(secondChange?.id));
  store.edit(base.scope, secondResult, "prefers water");
  expect(() => journal.rollback(second)).toThrow("Dream result changed");
  expect(store.locate(secondResult)?.text).toBe("prefers water");
});

it("refuses dream evidence belonging to a different subject or changed after proposal", () => {
  const journal = new DreamJournal(db);
  const guest = store.remember({ ...base, text: "prefers tea", subject: "guest:one" });
  expect(() =>
    journal.propose("model", [
      { subject: "owner", scope: base.scope, text: "tea", reason: "test", sourceIds: [guest] },
    ]),
  ).toThrow();
  const dream = journal.propose("model", [
    { subject: "guest:one", scope: base.scope, text: "tea", reason: "test", sourceIds: [guest] },
  ]);
  if (dream === null) throw new Error("Expected dream");
  store.edit(base.scope, guest, "prefers coffee");
  expect(() => journal.accept(String(journal.list(dream).changes[0]?.id))).toThrow(
    "Dream evidence changed",
  );
});

it("migrates old memories to unknown and isolates subjects before ranking and supersession", () => {
  const legacyDir = NodePath.join(dir, "legacy");
  NodeFS.mkdirSync(NodePath.join(legacyDir, "tess"), { recursive: true });
  const legacy = new NodeSqlite.DatabaseSync(NodePath.join(legacyDir, "tess", "tess.sqlite"));
  legacy.exec(`CREATE TABLE memories (id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, text TEXT NOT NULL,
    scope TEXT NOT NULL, provenance TEXT NOT NULL, confidence REAL NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, supersededBy TEXT, embedding BLOB) STRICT;
    INSERT INTO memories(id,kind,text,scope,provenance,confidence,created)
    VALUES('old','semantic','tea preference','project','test',1,1);`);
  legacy.close();
  const migrated = new TessDatabase(legacyDir);
  try {
    const memories = new MemoryStore(migrated);
    expect(memories.locate("old")?.subject).toBe("unknown");
    expect(memories.locate("old")?.layer).toBe("semantic");
    const owner = memories.remember({ ...base, text: "tea preference", subject: "owner" });
    const profile = memories.remember({
      ...base,
      text: "uses a screen reader",
      subject: "owner",
      layer: "profile",
    });
    expect(memories.locate(profile)?.layer).toBe("profile");
    memories.remember({ ...base, text: "tea preference", subject: "guest:one" });
    expect(memories.recallAll({ query: "tea", subject: "owner" }).map((item) => item.id)).toEqual([
      owner,
    ]);
    expect(() =>
      memories.remember({
        ...base,
        text: "tea preference",
        subject: "guest:one",
        supersedes: owner,
      }),
    ).toThrow();
    expect(memories.locate(owner)?.supersededBy).toBeNull();
  } finally {
    migrated.close();
  }
});

it("redacts secrets in text, metadata and edits before they reach the DB or WAL", () => {
  const examples = [
    "sk-proj-syntheticKey12345",
    "syntheticBearer12345",
    "syntheticEnv12345",
    "syntheticPem12345",
    "syntheticJson12345",
  ];
  const text = `Use ${examples[0]}\nBearer ${examples[1]}\nexport CONFIG='${examples[2]}'\n-----BEGIN RSA PRIVATE KEY-----\n${examples[3]}\n-----END RSA PRIVATE KEY-----\n{"apiKey":"${examples[4]}"}`;
  const id = store.remember({
    ...base,
    text,
    provenance: text,
    embedding: new Float32Array([1, 1]),
  });
  store.edit(base.scope, id, text);
  const row = store.list(base.scope)[0];
  expect(row?.text).toContain("Use [redacted]");
  for (const secret of examples) {
    expect(JSON.stringify(row)).not.toContain(secret);
    for (const path of [db.path, `${db.path}-wal`])
      expect(NodeFS.readFileSync(path).includes(secret)).toBe(false);
  }
  expect(db.sql.prepare("SELECT embedding FROM memories").get()?.embedding).toBeNull();
});

it("fuses lexical and semantic ranks, scopes before ranking and suppresses contradictions", () => {
  const remember = (text: string, v: number[], supersedes?: string) =>
    store.remember({
      ...base,
      text,
      embedding: new Float32Array(v),
      ...(supersedes ? { supersedes } : {}),
    });
  const obsolete = remember("tram timetable", [1, 0]);
  const both = remember("tram Blue Line leaves at seven", [0.9, 0.1], obsolete);
  const lexical = remember("tram tram", [-1, 0]);
  const semantic = remember("take rail transit at dawn", [1, 0]);
  store.remember({
    ...base,
    scope: "elsewhere",
    text: "tram",
    embedding: new Float32Array([1, 0]),
  });
  const input = { scope: base.scope, query: "tram", embedding: new Float32Array([1, 0]) };
  const result = store.recall(input).map((m) => m.id);
  expect(result[0]).toBe(both);
  expect(new Set(result)).toEqual(new Set([both, lexical, semantic]));
  expect(store.recall({ ...input, includeSuperseded: true }).map((m) => m.id)).toContain(obsolete);
  store.pin(base.scope, semantic, true);
  expect(store.list(base.scope)[0]?.id).toBe(semantic);
  store.edit(base.scope, semantic, "updated text");
  expect(store.recall(input).map((m) => m.id)).not.toContain(semantic);
});

it("binds forget confirmation to the reviewed revisions and caller; erases FTS, pages and WAL", () => {
  const text = "ForgettingCanary5137";
  const id = store.remember({ ...base, text });
  const selector = { query: text };
  const preview = () => {
    const result = store.forget(base.scope, selector, { phase: "preview" }, "thread1");
    if (result.phase !== "preview") throw new Error("Expected preview");
    expect(result.matches).toEqual([{ id, snippet: text }]);
    return { phase: "confirm" as const, token: result.token };
  };
  const stale = preview();
  store.pin(base.scope, id, true);
  expect(() => store.forget(base.scope, selector, stale, "thread1")).toThrow();
  const confirm = preview();
  expect(() => store.forget(base.scope, selector, confirm, "thread2")).toThrow();
  db.checkpoint();
  expect(NodeFS.readFileSync(db.path).includes(text)).toBe(true);
  expect(store.forget(base.scope, selector, confirm, "thread1")).toEqual({
    phase: "confirm",
    deleted: 1,
  });
  // Both callers checkpoint after pruning derived memories, outside the forget transaction.
  db.checkpoint();
  expect(recall(text)).toEqual([]);
  expect(NodeFS.statSync(`${db.path}-wal`).size).toBe(0);
  const bytes = NodeFS.readFileSync(db.path);
  expect(bytes.includes(text)).toBe(false);
  expect(bytes.includes(text.toLowerCase())).toBe(false);
  const ledger = new HashChainLedger(db);
  expect(ledger.verifyChain()).toBe(true);
  expect(() => db.sql.exec("UPDATE audit_ledger SET count=22")).toThrow("append only");
  db.sql.exec("DROP TRIGGER audit_no_update; UPDATE audit_ledger SET count=22 WHERE seq=1");
  expect(ledger.verifyChain()).toBe(false);
});

it("counts distinct signals and threads, expires proposals and only accepts the host owner capability", () => {
  let now = 0;
  const owner = createOwnerCapability();
  const genomes = new GenomeStore(db, owner, () => now);
  const original = genomes.current().genomeGeneration;
  const observe = (id: string, thread: string, key = "tone") =>
    genomes.observe({ id, thread, key, scope: "global", value: "plain" });
  observe("1", "a");
  observe("2", "a");
  observe("3", "a");
  observe("1", "b");
  expect(genomes.inbox()).toEqual([]);
  observe("4", "b");
  const id = genomes.inbox()[0]!.id;
  expect(() => genomes.ratifyProposal("owner", id)).toThrow("Owner");
  expect(() => genomes.dismissProposal(createOwnerCapability(), id)).toThrow("Owner");
  const ratified = genomes.ratifyProposal(owner, id);
  expect(ratified).not.toBe(original);
  expect(genomes.current().genome.preferences).toEqual([
    { scope: "global", key: "tone", value: "plain" },
  ]);
  genomes.rollback(owner, original);
  expect(genomes.current().genome.preferences).toEqual([]);
  genomes.rollback(owner, ratified);
  observe("5", "a", "format");
  observe("6", "a", "format");
  observe("7", "b", "format");
  const expires = genomes.inbox()[0]!.id;
  now += 21 * 86_400_000;
  expect(genomes.inbox()).toEqual([]);
  expect(() => genomes.ratifyProposal(owner, expires)).toThrow("no longer open");
});

it("pins private context, freezes the public identity, and caps UTF-8 tails on each surface", () => {
  const session = {
    ...new GenomeStore(db, createOwnerCapability()).current(),
    retentionOk: true,
    project: "p",
    ownerProfile: "owner-private",
    projectSummary: "private-summary",
    openProposals: 1,
  };
  session.genome.preferences.push({ scope: "global", key: "private-pref", value: "terse" });
  const a = new ContextAssembler(session);
  const b = new ContextAssembler({ ...session, ownerProfile: "different", retentionOk: false });
  expect(a.prefixHash).toBe(b.prefixHash);
  expect(JSON.stringify(renderIdentityFiles(session.genome))).not.toContain("private");
  session.genome.preferences[0]!.value = "changed";
  for (const [mode, cap] of [
    ["voice", 350],
    ["chat", 1500],
    ["briefing", 2500],
  ] as const) {
    const turn = {
      mode,
      retentionOk: true,
      heard: { tone: "calm", sarcasm: 0, confidence: 1 },
      memories: [{ text: "private " + "🧠".repeat(3000) }],
      fleetDelta: "private-fleet",
    };
    const trusted = a.assemble(turn);
    expect(trusted.prefixHash).toBe(b.prefixHash);
    expect(trusted.privateBlock).toContain("terse");
    expect(trusted.tail).toContain('<heard tone="calm"');
    expect(trusted.tail).toContain("Memory: private");
    expect(Buffer.byteLength(trusted.tail)).toBeLessThanOrEqual(cap);
    for (const blocked of [b.assemble(turn), a.assemble({ ...turn, retentionOk: false })]) {
      expect(blocked).not.toHaveProperty("privateBlock");
      expect(JSON.stringify(blocked)).not.toContain("private");
    }
  }
  expect(rollingHistory([{ text: "1234567" }], 10, false).freshContext).toBe(true);
  expect(rollingHistory([{ text: "recent" }], 100, true).history).toEqual([]);
});

it("stores a scrubbed owner profile with editable and resettable revisions", () => {
  const profiles = new ProfileStore(db);
  const initial = profiles.current();
  expect(initial.profile).toEqual({
    preferredAnswerLength: null,
    tone: null,
    names: {},
    vocabulary: [],
    likes: [],
    dislikes: [],
  });
  const updated = profiles.update({
    preferredAnswerLength: "short",
    tone: "direct",
    names: { Lira: "the study control center" },
    vocabulary: ["Lira"],
    likes: ["concise answers"],
  });
  expect(updated.revision).toBe(initial.revision + 1);
  expect(updated.profile.names.Lira).toBe("the study control center");
  expect(profiles.current().profile.preferredAnswerLength).toBe("short");
  const replaced = profiles.replace({
    preferredAnswerLength: "detailed",
    tone: "warm",
    names: { Tess: "the local assistant" },
    vocabulary: ["Tess"],
    likes: [],
    dislikes: ["noise"],
  });
  expect(replaced.profile.vocabulary).toEqual(["Tess"]);
  expect(replaced.profile.likes).toEqual([]);
  const reset = profiles.reset();
  expect(reset.profile.names).toEqual({});
  expect(reset.revision).toBe(replaced.revision + 1);
  expect(new HashChainLedger(db).verifyChain()).toBe(true);
});

it("allocates context bytes by priority before source order", () => {
  const result = budgetContextSources(
    [
      { name: "Projects", text: "project details", priority: 40, budget: 80 },
      { name: "Conversation", text: "latest exchange", priority: 100, budget: 80 },
      { name: "Memory", text: "remembered fact", priority: 90, budget: 40 },
    ],
    70,
  );
  expect(result.text.indexOf("Conversation:")).toBe(0);
  expect(result.text).toContain("Memory:");
  expect(result.text).not.toContain("project details");
  expect(result.usedBytes).toBeLessThanOrEqual(70);
  expect(Buffer.byteLength(result.text)).toBe(result.usedBytes);
  const assembler = new ContextAssembler({
    ...new GenomeStore(db, createOwnerCapability()).current(),
    retentionOk: true,
    project: "p",
    ownerProfile: "owner",
    projectSummary: "",
    openProposals: 0,
  });
  const assembled = assembler.assemble({
    mode: "voice",
    retentionOk: true,
    sources: [
      { name: "Low", text: "low priority", priority: 1, budget: 100 },
      { name: "High", text: "high priority", priority: 100, budget: 100 },
    ],
  });
  expect(assembled.tail).toContain("High: high priority");
  expect(Buffer.byteLength(assembled.tail)).toBeLessThanOrEqual(350);
});

it("represents ten active threads, reports only fleet changes and compares paths within a repo", () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    host: i % 2 ? "Mac" : "Dell",
    threadId: `thread-${i}`,
    repository: i < 2 ? "same" : String(i),
    worktree: `tree-${i}`,
    branch: `big/branch-${i}`,
    status: "running",
    files: ["src/index.ts"],
  }));
  const digest = fleetDigest(entries);
  expect(digest.split("\n")).toHaveLength(10);
  expect(Buffer.byteLength(digest)).toBeLessThanOrEqual(350);
  expect(fleetDigest(entries, entries)).toBe("");
  expect(fleetDigest(entries.slice(1), entries)).toMatch(/^done /);
  expect(fileOverlaps(entries)).toHaveLength(1);
});

it("plans dated contradiction corrections and precomputes context only after acceptance", () => {
  const journal = new DreamJournal(db);
  const older = store.remember({
    ...base,
    text: "Krish's editor is VS Code",
    subject: "owner",
    layer: "profile",
  });
  const newer = store.remember({
    ...base,
    kind: "episodic",
    layer: "episodic",
    text: "Krish's editor is Cursor",
    subject: "owner",
  });
  db.sql.prepare("UPDATE memories SET created=? WHERE id=?").run(db.now() - 60_000, older);
  const proposals = planDream({ memories: store.listAll(100, true), now: db.now() });
  const correction = proposals.find((proposal) => proposal.targetId === older);
  expect(correction?.text).toBe("Krish's editor is Cursor");
  expect(correction?.sourceIds).toEqual([older, newer]);
  expect(proposals.some((proposal) => proposal.text?.startsWith("Inference:"))).toBe(true);
  expect(journal.latestContextBriefing({ subject: "owner", scope: base.scope })).toBeNull();
  const dream = journal.propose("local-rule-based-v1", proposals);
  expect(dream).not.toBeNull();
  if (dream === null) throw new Error("Expected dream");
  const change = journal.list(dream).changes.find((entry) => entry.targetId === older);
  expect(change).toBeDefined();
  const accepted = journal.accept(String(change?.id));
  expect(store.locate(older)?.supersededBy).toBe(accepted);
  expect(store.locate(accepted)?.layer).toBe("profile");
  const briefing = journal.latestContextBriefing({ subject: "owner", scope: base.scope });
  expect(briefing?.text).toContain("Krish's editor is Cursor");
  expect(briefing?.sources.map((source) => source.id)).toContain(accepted);
});

it("archives old episodic memory through review and restores it on rollback", () => {
  const journal = new DreamJournal(db);
  const old = store.remember({
    ...base,
    kind: "episodic",
    layer: "episodic",
    text: "temporary meeting note",
    subject: "owner",
    confidence: 0.8,
  });
  db.sql.prepare("UPDATE memories SET created=? WHERE id=?").run(db.now() - 31 * 86_400_000, old);
  const proposals = planDream({ memories: store.listAll(100, true), now: db.now() });
  const archive = proposals.find(
    (proposal) => proposal.operation === "archive_memory" && proposal.targetId === old,
  );
  expect(archive).toBeDefined();
  if (!archive) throw new Error("Expected archive proposal");
  const dream = journal.propose("local-rule-based-v1", [archive]);
  if (dream === null) throw new Error("Expected dream");
  const change = journal.list(dream).changes[0];
  expect(change?.operation).toBe("archive_memory");
  journal.accept(String(change?.id));
  expect(store.locate(old)?.archived).toBe(true);
  expect(recall("temporary meeting note")).toEqual([]);
  expect(store.list(base.scope, 10, false).map((memory) => memory.id)).not.toContain(old);
  expect(store.list(base.scope, 10, false, true).map((memory) => memory.id)).toContain(old);
  journal.rollback(dream);
  expect(store.locate(old)?.archived).toBe(false);
  expect(recall("temporary meeting note").map((memory) => memory.id)).toContain(old);
});

it("plans explicit aliases once from their source memory", () => {
  const journal = new DreamJournal(db);
  const personal = new PersonalMemoryStore(db);
  const source = store.remember({
    ...base,
    text: "beta means project:migration-api",
    subject: "owner",
  });
  const proposals = planDream({
    memories: store.listAll(100, true),
    aliases: personal.listAliases(),
    now: db.now(),
  });
  const aliasProposal = proposals.find((proposal) => proposal.targetId === source);
  expect(aliasProposal?.sourceIds).toEqual([source]);
  if (!aliasProposal) throw new Error("Expected alias proposal");
  const dream = journal.propose("local-rule-based-v1", [aliasProposal]);
  if (dream === null) throw new Error("Expected dream");
  journal.accept(String(journal.list(dream).changes[0]?.id));
  expect(personal.resolveAlias({ phrase: "beta", scope: base.scope, subject: "owner" })).toEqual([
    { id: expect.any(String), entityId: "project:migration-api", sourceId: expect.any(String) },
  ]);
  const repeated = planDream({
    memories: store.listAll(100, true),
    aliases: personal.listAliases(),
    now: db.now(),
  });
  expect(
    repeated.some(
      (proposal) => proposal.text === "beta means project:migration-api" && proposal.targetId,
    ),
  ).toBe(false);
});

it("derives aliases only from accepted sourced dream memory", () => {
  const journal = new DreamJournal(db);
  const personal = new PersonalMemoryStore(db);
  const source = store.remember({ ...base, text: "team uses beta", subject: "owner" });
  const dream = journal.propose("local-rule-based-v1", [
    {
      subject: "owner",
      scope: base.scope,
      text: "beta means project:migration-api",
      reason: "explicit alias evidence",
      sourceIds: [source],
      layer: "semantic",
    },
  ]);
  if (dream === null) throw new Error("Expected dream");
  const change = journal.list(dream).changes[0];
  const result = journal.accept(String(change?.id));
  expect(personal.resolveAlias({ phrase: "beta", scope: base.scope, subject: "owner" })).toEqual([
    { id: expect.any(String), entityId: "project:migration-api", sourceId: result },
  ]);
  journal.rollback(dream);
  expect(personal.resolveAlias({ phrase: "beta", scope: base.scope, subject: "owner" })).toEqual(
    [],
  );
});

it("scrubs a real legacy mind_events table when opening the database", () => {
  const legacyDir = NodePath.join(dir, "legacy-mind-events");
  NodeFS.mkdirSync(NodePath.join(legacyDir, "tess"), { recursive: true });
  const dbPath = NodePath.join(legacyDir, "tess", "tess.sqlite");
  const legacy = new NodeSqlite.DatabaseSync(dbPath);
  const secret = "legacy-overheard-raw-text";
  legacy.exec(`CREATE TABLE mind_events (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
    INSERT INTO mind_events(id,payload) VALUES('legacy-1','${secret}');`);
  legacy.close();

  const migrated = new TessDatabase(legacyDir);
  try {
    expect(
      migrated.sql
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mind_events'")
        .get(),
    ).toBeUndefined();
  } finally {
    migrated.close();
  }
  expect(NodeFS.readFileSync(dbPath).includes(Buffer.from(secret))).toBe(false);
});
