// oxlint-disable effecttsgo/node-builtin-import -- builds scratch fixtures on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { guardContent, hashToken, STALE_MS, TessHome, TessHomeRefusal } from "./TessHome.ts";

const roots: string[] = [];
const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-home-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const clean = { memoryTexts: [], erasedTokenHashes: new Set<string>() };
const write = (path: string, content = "x") => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};

describe("commit guard", () => {
  const file = (content: string) => [{ path: "skills/notes.md", content }];

  it("lets a plain skill through", () => {
    expect(
      guardContent(file("When asked to tidy a repo, list stale branches first."), clean),
    ).toEqual([]);
  });

  it("refuses secrets, contact details, quoted transcripts, live memories and erased tokens", () => {
    const cases = [
      "OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "Reach him at someone@example.com",
      "Krish: can you book the dentist on friday",
      "> I hate when the build breaks at night",
      "Krish said the bench by the lake is his favourite",
      "He likes oat milk in coffee every single morning, always.",
      "Remember the canary-locker-4417 case.",
    ];
    const context = {
      memoryTexts: ["He likes oat milk in coffee every single morning"],
      erasedTokenHashes: new Set([hashToken("canary-locker-4417")]),
    };
    for (const content of cases)
      expect(guardContent(file(content), context), content).not.toEqual([]);
  });
});

describe("home repo", () => {
  const artifact = (after: string) => ({
    id: "p1",
    title: "Sharper search tool description",
    files: [{ path: "tools/search.md", content: after }],
    context: clean,
  });

  it("keeps a proposal on its own branch until accepted, lands it as one commit, and reverts it", () => {
    const home = new TessHome(tempRoot());
    home.propose(artifact("Search Krish's projects by name.\n"));
    expect(home.pendingBranches()).toEqual(["proposal/p1"]);
    expect(NodeFS.existsSync(NodePath.join(home.root, "tools/search.md"))).toBe(false);

    const before = home.history().length;
    home.accept(artifact("Search Krish's projects by name.\n"));
    expect(home.history()).toHaveLength(before + 1);
    expect(home.history()[0]).toMatchObject({
      proposalId: "p1",
      subject: "Sharper search tool description",
    });
    expect(home.pendingBranches()).toEqual([]);
    expect(NodeFS.readFileSync(NodePath.join(home.root, "tools/search.md"), "utf8")).toContain(
      "by name",
    );

    home.revert("p1");
    expect(home.history()[0]!.revertOf).toBe(home.history()[1]!.sha);
    expect(NodeFS.existsSync(NodePath.join(home.root, "tools/search.md"))).toBe(false);
  });

  it("lands sibling proposals on the same file one after another, and rolls back past a later one", () => {
    const home = new TessHome(tempRoot());
    const policy = (id: string, rrfK: number) => ({
      id,
      title: `rrfK ${rrfK}`,
      files: [{ path: "mind/policy.json", content: `{ "rrfK": ${rrfK} }\n` }],
      context: clean,
    });
    home.propose(policy("a", 8));
    home.propose(policy("b", 10));
    const start = home.history().length;
    home.accept(policy("a", 8));
    home.accept(policy("b", 10));
    expect(home.history()).toHaveLength(start + 2);
    expect(home.git("status", "--porcelain")).toBe("");
    expect(home.pendingBranches()).toEqual([]);

    home.revert("a", [{ path: "mind/policy.json", content: `{ "rrfK": 15 }\n` }]);
    expect(home.history()[0]!.revertOf).toBe(home.history().find((c) => c.proposalId === "a")!.sha);
    expect(home.git("status", "--porcelain")).toBe("");
    expect(NodeFS.readFileSync(NodePath.join(home.root, "mind/policy.json"), "utf8")).toContain(
      "15",
    );
  });

  it("refuses paths outside the tracked folders and never commits scratch", () => {
    const home = new TessHome(tempRoot());
    for (const path of [
      "scratch/x.md",
      "../escape.md",
      "/etc/passwd",
      "README.md",
      "mind/../.env",
    ]) {
      expect(
        () => home.propose({ ...artifact("ok"), files: [{ path, content: "ok" }] }),
        path,
      ).toThrow(TessHomeRefusal);
    }
    home.ensure();
    write(NodePath.join(home.scratch, "trip/plan.md"), "private");
    expect(home.git("status", "--porcelain")).toBe("");
  });

  it("refuses a guarded proposal without touching the repo", () => {
    const home = new TessHome(tempRoot());
    expect(() => home.propose(artifact("Krish: remind me about the dentist"))).toThrow(
      /quotes a conversation/,
    );
    expect(home.created).toBe(false);
  });
});

describe("scratch", () => {
  const day = 86_400_000;

  it("reuses a similar topic folder and locks it while the agent runs", () => {
    const home = new TessHome(tempRoot());
    const first = home.resolveScratchTarget(
      { title: "Compare flight prices to Tokyo" },
      process.pid,
    );
    expect(first).toMatchObject({ topic: "compare-flight-prices-tokyo", reused: false });
    home.finishScratchTask({ path: first.path, summary: "Compared three airlines." });
    const again = home.resolveScratchTarget({ title: "flight prices Tokyo, March" }, process.pid);
    expect(again).toMatchObject({ path: first.path, reused: true });
    expect(home.isActive(first.topic)).toBe(true);
    // Another live agent's folder is never shared: a second task gets its own.
    const live = new TessHome(home.root, { isAlive: () => true });
    const parallel = live.resolveScratchTarget({ title: "Tokyo flight prices" }, 999_999);
    expect(parallel.path).not.toBe(first.path);
  });

  it("cleans up behind a finished agent and leaves NOTES.md", () => {
    const home = new TessHome(tempRoot());
    const { path, topic } = home.resolveScratchTarget(
      { title: "Resize holiday photos" },
      process.pid,
    );
    write(NodePath.join(path, "resize.py"), "print('hi')");
    write(NodePath.join(path, "node_modules/sharp/index.js"));
    write(NodePath.join(path, "__pycache__/resize.pyc"));
    write(NodePath.join(path, "run.log"));
    const actions = home.finishScratchTask({ path, summary: "Resized 40 photos to 1080p." });
    expect(actions.map((a) => a.kind)).toEqual(["trash", "trash", "trash"]);
    expect(NodeFS.readdirSync(path).toSorted()).toEqual(["NOTES.md", "resize.py"]);
    expect(NodeFS.readFileSync(NodePath.join(path, "NOTES.md"), "utf8")).toContain(
      "Resized 40 photos",
    );
    expect(home.isActive(topic)).toBe(false);
  });

  it("tidies a messy scratch reversibly, skipping active folders", () => {
    let now = Date.parse("2026-12-04T12:00:00Z");
    const home = new TessHome(tempRoot(), { now: () => now, isAlive: (pid) => pid === 4242 });
    const s = (rel: string) => NodePath.join(home.scratch, rel);
    write(s("tokyo-flights/prices.csv"), "jal,812");
    write(s("tokyo-flights/NOTES.md"), "# Tokyo flights\n");
    write(s("flights-tokyo-march/prices.csv"), "ana,790");
    write(s("task-1234/NOTES.md"), "# Garden watering schedule\n");
    write(s("task-1234/plan.md"), "water on tuesdays");
    write(s("receipts/jan.pdf"), "PDF-1");
    write(s("receipts-copy/jan.pdf"), "PDF-1");
    write(s("receipts-copy/build/out.bin"), "junk");
    write(s("empty-one/.DS_Store"), "");
    write(s("old-essay/draft.md"), "draft");
    const old = (now - STALE_MS - day) / 1000;
    NodeFS.utimesSync(s("old-essay/draft.md"), old, old);
    write(s("tokyo-hotels-live/.tess-active"), "4242\n");
    write(s("tokyo-hotels-live/node_modules/x.js"));

    const actions = home.tidy();
    const kinds = (kind: string) => actions.filter((a) => a.kind === kind);

    expect(NodeFS.existsSync(s("tokyo-flights/flights-tokyo-march/prices.csv"))).toBe(true);
    expect(kinds("merge").map((a) => a.reason)).toEqual(["similar to tokyo-flights"]);
    expect(NodeFS.existsSync(s("garden-watering-schedule/plan.md"))).toBe(true);
    expect(NodeFS.existsSync(s("receipts-copy/jan.pdf"))).toBe(false);
    expect(kinds("trash").some((a) => a.reason === "duplicate of scratch/receipts/jan.pdf")).toBe(
      true,
    );
    expect(NodeFS.existsSync(s("receipts-copy/build"))).toBe(false);
    expect(NodeFS.existsSync(s("empty-one"))).toBe(false);
    expect(NodeFS.existsSync(s("archive/old-essay/draft.md"))).toBe(true);
    // The live agent's folder is untouched, junk and all.
    expect(NodeFS.existsSync(s("tokyo-hotels-live/node_modules/x.js"))).toBe(true);
    expect(actions.some((a) => a.from.includes("tokyo-hotels-live"))).toBe(false);
    // Nothing unique was deleted: every trashed item still exists in .trash.
    for (const a of kinds("trash"))
      expect(NodeFS.existsSync(NodePath.join(home.root, a.to!))).toBe(true);

    const merge = kinds("merge")[0]!;
    home.restore(merge.id);
    expect(NodeFS.existsSync(s("flights-tokyo-march/prices.csv"))).toBe(true);
    const dup = kinds("trash").find((a) => a.reason.startsWith("duplicate"))!;
    home.restore(dup.id);
    expect(NodeFS.readFileSync(s("receipts-copy/jan.pdf"), "utf8")).toBe("PDF-1");
    expect(home.journal().find((a) => a.id === dup.id)?.restored).toBe(true);
    expect(() => home.restore(dup.id)).toThrow(/Already restored/);

    now += 31 * day;
    const purged = home.tidy().filter((a) => a.kind === "purge");
    expect(purged.length).toBeGreaterThan(0);
  });

  it("erases incident files outright, trash and journal included", () => {
    const home = new TessHome(tempRoot());
    const { path } = home.resolveScratchTarget({ title: "Locker notes" }, process.pid);
    write(NodePath.join(path, "a.md"), "code canary-locker-4417");
    write(NodePath.join(path, "b.md"), "unrelated");
    home.finishScratchTask({ path, summary: "Wrote notes" });
    write(NodePath.join(home.scratch, ".trash/1-x/old.md"), "CANARY-LOCKER-4417 again");
    const target = { tokens: ["canary-locker-4417"] };
    expect(home.previewErase(target)).toBe(2);
    home.erase(target);
    expect(home.previewErase(target)).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(path, "b.md"))).toBe(true);
  });
});
