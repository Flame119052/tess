// oxlint-disable effecttsgo/extends-native-error -- this standalone kernel package has no Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import -- standalone kernel storage runs outside Effect services.
// oxlint-disable effecttsgo/global-date -- formats journal timestamps from the injected clock.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface TessHomeCommit {
  readonly sha: string;
  readonly subject: string;
  readonly at: string;
  readonly proposalId: string | null;
  readonly revertOf: string | null;
}

export interface TessScratchFolder {
  readonly name: string;
  readonly title: string;
  readonly files: number;
  readonly bytes: number;
  readonly modifiedAt: string;
  readonly active: boolean;
}

export interface TessTidyAction {
  readonly id: string;
  readonly at: string;
  readonly kind: "trash" | "move" | "merge" | "archive" | "purge" | "restore";
  readonly from: string;
  readonly to: string | null;
  readonly reason: string;
  readonly of: string | null;
  readonly restored: boolean;
}

/** The only top-level folders git tracks. Everything else in the home is ignored or refused. */
export const TRACKED_DIRS = ["skills", "playbooks", "persona", "tools", "mind"] as const;
export const TRASH_RETENTION_MS = 30 * 86_400_000;
export const STALE_MS = 60 * 86_400_000;
const SIMILAR = 0.5;
const ACTIVE_FILE = ".tess-active";
const JOURNAL = ".journal.jsonl";
const RESERVED = new Set([".trash", "archive", JOURNAL]);
const JUNK_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "target",
  "coverage",
]);
const JUNK_FILE = /^\.DS_Store$|\.(tmp|pyc|log)$|~$/;
const STOP = new Set(["a", "an", "the", "and", "or", "for", "to", "of", "in", "on", "with", "my"]);
const GENERIC_NAME =
  /^(task|tmp|temp|untitled|scratch|new-folder|job|work)[-_\d]*$|^[0-9a-f-]{8,}$/;

const GITIGNORE = `# Private: one-off task output, never committed.
scratch/
*.secret
.env*
`;

export interface GuardContext {
  /** Live memory texts: anything quoting one is personal. */
  readonly memoryTexts: ReadonlyArray<string>;
  /** sha256 hashes of erased-incident tokens, as written by `rememberErased`. */
  readonly erasedTokenHashes: ReadonlySet<string>;
}

export interface HomeFile {
  readonly path: string;
  readonly content: string;
}

export class TessHomeRefusal extends Error {
  readonly reasons: ReadonlyArray<string>;
  constructor(reasons: ReadonlyArray<string>) {
    super(reasons.join("; "));
    this.reasons = reasons;
  }
}

export const hashToken = (token: string) =>
  NodeCrypto.createHash("sha256").update(`tess-erased:${token.trim().toLowerCase()}`).digest("hex");

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_'-]+/gu) ?? [];
const topicWords = (text: string) =>
  new Set(words(text.replace(/[-_]/g, " ")).filter((w) => w.length > 1 && !STOP.has(w)));
const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
};
export const slugify = (text: string) =>
  [...topicWords(text)]
    .slice(0, 4)
    .join("-")
    .replace(/[^a-z0-9-]/g, "") || "task";

const SECRET =
  /sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[abprs]-|\b(api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*\S{8,}/i;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE = /\+?\d[\d ().-]{8,}\d/;
const SPEAKER_LINE = /^\s*(krish|krishay|owner|user|me|he|tess|assistant|speaker \d)\s*:/im;
const QUOTED = /["“][^"”\n]{60,}["”]|^\s*>\s+\S/m;
const SAYS = /\b(krish|he|the owner)\s+(said|says|told me|asked|mentioned)\b/i;

/**
 * The commit guard. Git history outlives the erase protocol, so anything personal, quoted or
 * secret is refused here rather than committed and later impossible to forget.
 */
export const guardContent = (files: ReadonlyArray<HomeFile>, context: GuardContext) => {
  const reasons: string[] = [];
  const memories = context.memoryTexts.map(normalize).filter((m) => m.length >= 16);
  for (const file of files) {
    const text = file.content;
    const flat = normalize(text);
    const add = (why: string) => reasons.push(`${file.path}: ${why}`);
    if (SECRET.test(text)) add("looks like a secret");
    if (EMAIL.test(text) || PHONE.test(text)) add("contains an email address or phone number");
    if (SPEAKER_LINE.test(text) || QUOTED.test(text) || SAYS.test(text)) {
      add("quotes a conversation");
    }
    if (memories.some((m) => flat.includes(m))) add("repeats a live memory");
    const tokens = flat.split(" ");
    let erased = false;
    for (let i = 0; i < tokens.length && !erased; i++) {
      for (let n = 1; n <= 4 && i + n <= tokens.length; n++) {
        const gram = tokens.slice(i, i + n).join(" ");
        const bare = gram.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (
          context.erasedTokenHashes.has(hashToken(gram)) ||
          context.erasedTokenHashes.has(hashToken(bare))
        ) {
          erased = true;
          break;
        }
      }
    }
    if (erased) add("names an erased incident");
  }
  return reasons;
};

const exists = (p: string) => NodeFS.existsSync(p);
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

interface FileEntry {
  readonly abs: string;
  readonly size: number;
  readonly mtimeMs: number;
}

const walk = (dir: string, skip: (name: string, abs: string) => boolean = () => false) => {
  const out: FileEntry[] = [];
  const visit = (d: string) => {
    for (const entry of NodeFS.readdirSync(d, { withFileTypes: true })) {
      const abs = NodePath.join(d, entry.name);
      if (skip(entry.name, abs)) continue;
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) {
        const stat = NodeFS.statSync(abs);
        out.push({ abs, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  };
  if (exists(dir)) visit(dir);
  return out;
};

/**
 * Tess's home: a local git repo of her improvable, non-private artifacts, plus a git-ignored
 * scratch area for one-off delegated work. Everything here is synchronous and local; the Effect
 * service wraps it.
 */
export class TessHome {
  readonly root: string;
  readonly scratch: string;
  readonly #now: () => number;
  readonly #alive: (pid: number) => boolean;
  readonly #erasedPath: string | null;

  constructor(
    root: string,
    options: {
      readonly now?: () => number;
      readonly isAlive?: (pid: number) => boolean;
      /** Outside the home: hashes of erased-incident tokens, for the commit guard. */
      readonly erasedHashesPath?: string;
    } = {},
  ) {
    this.root = NodePath.resolve(root);
    this.scratch = NodePath.join(this.root, "scratch");
    this.#now = options.now ?? Date.now;
    this.#alive = options.isAlive ?? isAlive;
    this.#erasedPath = options.erasedHashesPath ?? null;
  }

  erasedHashes(): Set<string> {
    if (this.#erasedPath === null || !exists(this.#erasedPath)) return new Set();
    return new Set(JSON.parse(NodeFS.readFileSync(this.#erasedPath, "utf8")) as string[]);
  }

  /** Hashes only: the guard must recognise erased tokens without keeping them. */
  rememberErased(tokens: ReadonlyArray<string>) {
    if (this.#erasedPath === null || tokens.length === 0) return;
    const all = this.erasedHashes();
    for (const token of tokens) all.add(hashToken(token));
    NodeFS.mkdirSync(NodePath.dirname(this.#erasedPath), { recursive: true });
    NodeFS.writeFileSync(this.#erasedPath, JSON.stringify([...all]), { mode: 0o600 });
  }

  // ── Repo ────────────────────────────────────────────────────────────────

  git(...args: string[]) {
    return NodeChildProcess.execFileSync(
      "git",
      ["-C", this.root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Tess",
          GIT_AUTHOR_EMAIL: "tess@localhost",
          GIT_COMMITTER_NAME: "Tess",
          GIT_COMMITTER_EMAIL: "tess@localhost",
        },
      },
    ).trim();
  }

  get created() {
    return exists(NodePath.join(this.root, ".git"));
  }

  ensure() {
    if (this.created) return;
    NodeFS.mkdirSync(this.scratch, { recursive: true });
    for (const dir of TRACKED_DIRS) {
      NodeFS.mkdirSync(NodePath.join(this.root, dir), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(this.root, dir, ".gitkeep"), "");
    }
    NodeFS.writeFileSync(NodePath.join(this.root, ".gitignore"), GITIGNORE);
    NodeFS.writeFileSync(
      NodePath.join(this.root, "README.md"),
      "# Tess\n\nTess's skills, playbooks, persona, tool descriptions and mind settings. Each accepted improvement is one commit; `git revert` undoes it. Nothing personal belongs here: memory, sessions, dreams and anything quoting Krish stay in Tess's encrypted local stores.\n",
    );
    this.git("init", "-q", "-b", "main");
    this.git("add", "-A");
    this.git("commit", "-q", "-m", "Tess's home");
  }

  /** Paths are relative to the home and must sit inside a tracked folder. */
  checkPaths(files: ReadonlyArray<HomeFile>) {
    return files.flatMap((file) => {
      if (NodePath.isAbsolute(file.path)) return [`${file.path}: path must be relative`];
      const rel = NodePath.relative(this.root, NodePath.join(this.root, file.path));
      const top = rel.split(NodePath.sep)[0] ?? "";
      if (rel.startsWith("..") || !(TRACKED_DIRS as ReadonlyArray<string>).includes(top)) {
        return [`${file.path}: outside the tracked folders (${TRACKED_DIRS.join(", ")})`];
      }
      if (rel === top || /(^|\/)\.env|\.(pem|key|p12)$/i.test(rel)) {
        return [`${file.path}: not a trackable artifact file`];
      }
      return [];
    });
  }

  #refuseUnless(files: ReadonlyArray<HomeFile>, context: GuardContext) {
    const reasons = [...this.checkPaths(files), ...guardContent(files, context)];
    if (reasons.length > 0) throw new TessHomeRefusal(reasons);
  }

  #branch = (id: string) => `proposal/${id.replace(/[^\w.-]/g, "-")}`;

  #hasBranch(branch: string) {
    try {
      this.git("rev-parse", "--verify", "-q", `refs/heads/${branch}`);
      return true;
    } catch {
      return false;
    }
  }

  /** A proposal is a branch with one commit; nothing reaches main until it is accepted. */
  propose(input: {
    readonly id: string;
    readonly title: string;
    readonly files: ReadonlyArray<HomeFile>;
    readonly context: GuardContext;
  }) {
    this.#refuseUnless(input.files, input.context);
    this.ensure();
    const branch = this.#branch(input.id);
    this.git("checkout", "-q", "-B", branch, "main");
    try {
      for (const file of input.files) {
        const abs = NodePath.join(this.root, file.path);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, file.content);
      }
      this.git("add", "--", ...input.files.map((f) => f.path));
      this.git(
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        `${input.title}\n\nTess-Proposal: ${input.id}`,
      );
      return { branch, sha: this.git("rev-parse", "HEAD") };
    } finally {
      this.git("checkout", "-q", "-f", "main");
    }
  }

  /**
   * Approval lands the proposal as exactly one commit on main. Artifacts are whole files, so the
   * commit writes them onto the current main rather than replaying the branch: sibling proposals
   * from one cycle touch the same file and would otherwise conflict.
   */
  accept(input: {
    readonly id: string;
    readonly title: string;
    readonly files: ReadonlyArray<HomeFile>;
    readonly context: GuardContext;
  }) {
    this.#refuseUnless(input.files, input.context);
    this.ensure();
    return this.#onMain(() => {
      this.#commitFiles(input.files, `${input.title}\n\nTess-Proposal: ${input.id}`);
      const branch = this.#branch(input.id);
      if (this.#hasBranch(branch)) this.git("branch", "-q", "-D", branch);
      return this.git("rev-parse", "HEAD");
    });
  }

  reject(id: string) {
    const branch = this.#branch(id);
    if (this.created && this.#hasBranch(branch)) this.git("branch", "-q", "-D", branch);
  }

  /**
   * Rollback is `git revert` of the proposal's commit. When a later approval touched the same
   * file the revert would conflict, so it commits `restored` (the pre-approval content) instead,
   * with the same revert message.
   */
  revert(id: string, restored: ReadonlyArray<HomeFile> = []) {
    if (!this.created) return null;
    const sha = this.git("log", "main", "-n", "1", "--format=%H", `--grep=Tess-Proposal: ${id}$`);
    if (!sha) return null;
    return this.#onMain(() => {
      try {
        this.git("revert", "--no-edit", sha);
      } catch (error) {
        this.#abortInProgress();
        if (restored.length === 0) throw error;
        const subject = this.git("log", "-n", "1", "--format=%s", sha);
        this.#commitFiles(restored, `Revert "${subject}"\n\nThis reverts commit ${sha}.`);
      }
      return this.git("rev-parse", "HEAD");
    });
  }

  #commitFiles(files: ReadonlyArray<HomeFile>, message: string) {
    for (const file of files) {
      const abs = NodePath.join(this.root, file.path);
      NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
      NodeFS.writeFileSync(abs, file.content);
    }
    this.git("add", "--", ...files.map((f) => f.path));
    this.git("commit", "-q", "--allow-empty", "-m", message);
  }

  #abortInProgress() {
    for (const args of [
      ["cherry-pick", "--abort"],
      ["revert", "--abort"],
    ]) {
      try {
        this.git(...args);
      } catch {
        continue;
      }
    }
  }

  /** Runs on a clean main; any git failure leaves main as it was, never mid-operation. */
  #onMain<A>(work: () => A): A {
    this.git("checkout", "-q", "-f", "main");
    const head = this.git("rev-parse", "HEAD");
    try {
      return work();
    } catch (error) {
      this.#abortInProgress();
      this.git("reset", "-q", "--hard", head);
      throw error;
    }
  }

  history(limit = 50): TessHomeCommit[] {
    if (!this.created) return [];
    const out = this.git("log", "main", `-n${limit}`, "--format=%H%x1f%s%x1f%cI%x1f%b%x1e");
    return out
      .split("\x1e")
      .map((row) => row.trim())
      .filter(Boolean)
      .map((row) => {
        const [sha = "", subject = "", at = "", body = ""] = row.split("\x1f");
        const proposalId = /Tess-Proposal: (\S+)/.exec(body)?.[1] ?? null;
        const revertOf = /This reverts commit ([0-9a-f]+)/.exec(body)?.[1] ?? null;
        return { sha, subject, at, proposalId, revertOf };
      });
  }

  pendingBranches() {
    if (!this.created) return [];
    return this.git("branch", "--list", "proposal/*", "--format=%(refname:short)")
      .split("\n")
      .filter(Boolean);
  }

  // ── Scratch ─────────────────────────────────────────────────────────────

  #folders() {
    if (!exists(this.scratch)) return [];
    return NodeFS.readdirSync(this.scratch, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !RESERVED.has(e.name))
      .map((e) => e.name);
  }

  #notesTitle(folder: string) {
    const notes = NodePath.join(this.scratch, folder, "NOTES.md");
    if (!exists(notes)) return "";
    return (
      NodeFS.readFileSync(notes, "utf8")
        .split("\n")
        .find((l) => l.trim())
        ?.replace(/^#+\s*/, "") ?? ""
    );
  }

  #topic(folder: string) {
    return topicWords(`${folder} ${this.#notesTitle(folder)}`);
  }

  /** In use by a running agent (live lock) or by a git worktree checked out inside it. */
  isActive(folder: string) {
    const dir = NodePath.join(this.scratch, folder);
    const lock = NodePath.join(dir, ACTIVE_FILE);
    if (exists(lock)) {
      const pid = Number(NodeFS.readFileSync(lock, "utf8").split("\n")[0]);
      if (Number.isInteger(pid) && pid > 0 && this.#alive(pid)) return true;
    }
    return walk(dir, (name) => JUNK_DIRS.has(name)).some(
      (f) => NodePath.basename(f.abs) === ".git",
    );
  }

  /**
   * Where a delegated one-off task works: a similar existing topic folder, else a new one.
   * The folder is locked to `pid` until `finishScratchTask`.
   */
  resolveScratchTarget(
    task: { readonly title: string; readonly description?: string },
    pid: number,
  ) {
    NodeFS.mkdirSync(this.scratch, { recursive: true });
    this.#ensureIgnored();
    const want = topicWords(`${task.title} ${task.description ?? ""}`);
    const titleWords = topicWords(task.title);
    let best: { name: string; score: number } | null = null;
    for (const name of this.#folders()) {
      if (this.isActive(name)) continue;
      const score = Math.max(
        jaccard(titleWords, this.#topic(name)),
        jaccard(want, this.#topic(name)),
      );
      if (score >= SIMILAR && (best === null || score > best.score)) best = { name, score };
    }
    const name = best?.name ?? this.#freeName(slugify(task.title));
    const dir = NodePath.join(this.scratch, name);
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, ACTIVE_FILE), `${pid}\n${task.title}\n`);
    return { path: dir, topic: name, reused: best !== null };
  }

  #ensureIgnored() {
    const ignore = NodePath.join(this.root, ".gitignore");
    if (!exists(ignore)) NodeFS.writeFileSync(ignore, GITIGNORE);
  }

  #freeName(base: string) {
    let name = base;
    for (let i = 2; exists(NodePath.join(this.scratch, name)); i++) name = `${base}-${i}`;
    return name;
  }

  #inScratch(abs: string) {
    const rel = NodePath.relative(this.scratch, NodePath.resolve(abs));
    if (rel === "" || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
      throw new TessHomeRefusal([`${abs} is not a scratch folder`]);
    }
    return rel.split(NodePath.sep)[0]!;
  }

  /** Clears what a finished agent left behind and writes the folder's NOTES.md. */
  finishScratchTask(input: { readonly path: string; readonly summary: string }) {
    const folder = this.#inScratch(input.path);
    const dir = NodePath.join(this.scratch, folder);
    NodeFS.rmSync(NodePath.join(dir, ACTIVE_FILE), { force: true });
    const actions = this.#isWorktreeFolder(dir) ? [] : this.#clearJunk(folder, "left by the task");
    const files = walk(dir, (name) => name === "NOTES.md" || name === ".git")
      .map((f) => NodePath.relative(dir, f.abs))
      .slice(0, 40);
    const notes = NodePath.join(dir, "NOTES.md");
    const date = new Date(this.#now()).toISOString().slice(0, 10);
    const section = `${exists(notes) ? "\n" : `# ${folder.replace(/-/g, " ")}\n\n`}## ${date}\n\n${input.summary.trim()}\n\n${
      files.length ? `Contents:\n${files.map((f) => `- ${f}`).join("\n")}\n` : "No files kept.\n"
    }${this.#isWorktreeFolder(dir) ? "\nA git worktree is still checked out here; remove it from its own repo with `git worktree remove`.\n" : ""}`;
    NodeFS.appendFileSync(notes, section);
    return actions;
  }

  #isWorktreeFolder(dir: string) {
    return walk(dir, (name) => JUNK_DIRS.has(name)).some(
      (f) => NodePath.basename(f.abs) === ".git",
    );
  }

  #clearJunk(folder: string, reason: string) {
    const dir = NodePath.join(this.scratch, folder);
    const junk: string[] = [];
    const visit = (d: string) => {
      for (const entry of NodeFS.readdirSync(d, { withFileTypes: true })) {
        const abs = NodePath.join(d, entry.name);
        if (entry.isDirectory()) {
          if (JUNK_DIRS.has(entry.name)) junk.push(abs);
          else if (entry.name !== ".git") visit(abs);
        } else if (JUNK_FILE.test(entry.name)) junk.push(abs);
      }
    };
    if (exists(dir)) visit(dir);
    return junk.map((abs) => this.#trash(abs, `junk ${reason}`));
  }

  listScratch(): TessScratchFolder[] {
    return this.#folders().map((name) => {
      const files = walk(NodePath.join(this.scratch, name));
      return {
        name,
        title: this.#notesTitle(name) || name,
        files: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        modifiedAt: new Date(Math.max(0, ...files.map((f) => f.mtimeMs))).toISOString(),
        active: this.isActive(name),
      };
    });
  }

  // ── Reversible moves and the journal ────────────────────────────────────

  #journalPath() {
    return NodePath.join(this.scratch, JOURNAL);
  }

  journal(): TessTidyAction[] {
    const path = this.#journalPath();
    if (!exists(path)) return [];
    const rows = NodeFS.readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TessTidyAction);
    const restored = new Set(rows.flatMap((r) => (r.kind === "restore" && r.of ? [r.of] : [])));
    return rows.map((r) => ({ ...r, restored: restored.has(r.id) })).toReversed();
  }

  #record(action: Omit<TessTidyAction, "id" | "at" | "restored">) {
    const full: TessTidyAction = {
      id: NodeCrypto.randomUUID(),
      at: new Date(this.#now()).toISOString(),
      restored: false,
      ...action,
    };
    NodeFS.mkdirSync(this.scratch, { recursive: true });
    NodeFS.appendFileSync(this.#journalPath(), `${JSON.stringify(full)}\n`);
    return full;
  }

  #rel = (abs: string) => NodePath.relative(this.root, abs);

  #move(from: string, to: string, kind: TessTidyAction["kind"], reason: string) {
    NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
    NodeFS.renameSync(from, to);
    return this.#record({ kind, from: this.#rel(from), to: this.#rel(to), reason, of: null });
  }

  /** Nothing is deleted outright: it waits in `.trash` for the retention period. */
  #trash(abs: string, reason: string) {
    const slot = NodePath.join(
      this.scratch,
      ".trash",
      `${this.#now()}-${NodeCrypto.randomUUID().slice(0, 8)}`,
    );
    return this.#move(abs, NodePath.join(slot, NodePath.basename(abs)), "trash", reason);
  }

  restore(actionId: string) {
    const action = this.journal().find((a) => a.id === actionId);
    if (!action || action.kind === "restore" || action.kind === "purge" || !action.to) {
      throw new TessHomeRefusal([`No reversible action ${actionId}`]);
    }
    if (action.restored) throw new TessHomeRefusal(["Already restored"]);
    const from = NodePath.join(this.root, action.from);
    const to = NodePath.join(this.root, action.to);
    if (!exists(to)) throw new TessHomeRefusal(["The moved item is gone (purged or erased)"]);
    if (exists(from)) throw new TessHomeRefusal([`${action.from} is in use again`]);
    NodeFS.mkdirSync(NodePath.dirname(from), { recursive: true });
    NodeFS.renameSync(to, from);
    return this.#record({
      kind: "restore",
      from: action.to,
      to: action.from,
      reason: `undo ${action.kind}`,
      of: action.id,
    });
  }

  // ── Tidy (idle dreaming) ───────────────────────────────────────────────

  tidy() {
    if (!exists(this.scratch)) return [];
    const actions: TessTidyAction[] = [];
    const now = this.#now();
    const trashDir = NodePath.join(this.scratch, ".trash");
    if (exists(trashDir)) {
      for (const slot of NodeFS.readdirSync(trashDir)) {
        const at = Number(slot.split("-")[0]);
        if (Number.isFinite(at) && now - at > TRASH_RETENTION_MS) {
          NodeFS.rmSync(NodePath.join(trashDir, slot), { recursive: true, force: true });
          actions.push(
            this.#record({
              kind: "purge",
              from: this.#rel(NodePath.join(trashDir, slot)),
              to: null,
              reason: "trash older than 30 days",
              of: null,
            }),
          );
        }
      }
    }
    const idle = () => this.#folders().filter((name) => !this.isActive(name));

    for (const name of idle()) actions.push(...this.#clearJunk(name, "cache or build output"));

    // Duplicates: identical files across idle folders keep the oldest copy.
    const seen = new Map<string, FileEntry>();
    const files = idle()
      .flatMap((name) => walk(NodePath.join(this.scratch, name), (n) => n === ".git"))
      .filter((f) => f.size > 0 && f.size < 50_000_000 && NodePath.basename(f.abs) !== "NOTES.md")
      .toSorted((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      const hash = NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(file.abs))
        .digest("hex");
      const kept = seen.get(hash);
      if (kept) actions.push(this.#trash(file.abs, `duplicate of ${this.#rel(kept.abs)}`));
      else seen.set(hash, file);
    }

    for (const name of idle()) {
      if (walk(NodePath.join(this.scratch, name)).length === 0) {
        actions.push(this.#trash(NodePath.join(this.scratch, name), "empty folder"));
      }
    }

    // Generic names take their topic from NOTES.md.
    for (const name of idle()) {
      const title = this.#notesTitle(name);
      if (GENERIC_NAME.test(name) && title) {
        const next = this.#freeName(slugify(title));
        if (next !== name && !GENERIC_NAME.test(next)) {
          actions.push(
            this.#move(
              NodePath.join(this.scratch, name),
              NodePath.join(this.scratch, next),
              "move",
              "named by topic",
            ),
          );
        }
      }
    }

    // Clusters: similar topics gather under the oldest folder of the group.
    const names = idle();
    const topics = new Map(names.map((n) => [n, this.#topic(n)]));
    const placed = new Set<string>();
    for (const anchor of names.toSorted(
      (a, b) =>
        NodeFS.statSync(NodePath.join(this.scratch, a)).birthtimeMs -
        NodeFS.statSync(NodePath.join(this.scratch, b)).birthtimeMs,
    )) {
      if (placed.has(anchor)) continue;
      placed.add(anchor);
      for (const other of names) {
        if (placed.has(other)) continue;
        if (jaccard(topics.get(anchor)!, topics.get(other)!) >= SIMILAR) {
          placed.add(other);
          actions.push(
            this.#move(
              NodePath.join(this.scratch, other),
              NodePath.join(this.scratch, anchor, other),
              "merge",
              `similar to ${anchor}`,
            ),
          );
        }
      }
    }

    // Stale work moves to the archive, still browsable.
    for (const name of idle()) {
      const newest = Math.max(0, ...walk(NodePath.join(this.scratch, name)).map((f) => f.mtimeMs));
      if (newest > 0 && now - newest > STALE_MS) {
        actions.push(
          this.#move(
            NodePath.join(this.scratch, name),
            NodePath.join(this.scratch, "archive", name),
            "archive",
            "untouched for 60 days",
          ),
        );
      }
    }
    return actions;
  }

  // ── Erasure ─────────────────────────────────────────────────────────────

  #matches(target: {
    readonly tokens: ReadonlyArray<string>;
    readonly from?: number;
    readonly to?: number;
  }) {
    const tokens = target.tokens.map((t) => t.toLowerCase()).filter((t) => t.length >= 3);
    return walk(this.scratch, (name) => name === ".git").filter((file) => {
      if (NodePath.basename(file.abs) === JOURNAL) return false;
      if (target.from !== undefined && target.to !== undefined) {
        if (file.mtimeMs >= target.from && file.mtimeMs <= target.to) return true;
      }
      if (tokens.length === 0 || file.size > 5_000_000) return false;
      const text = NodeFS.readFileSync(file.abs, "utf8").toLowerCase();
      return tokens.some((t) => text.includes(t));
    });
  }

  #journalMatches(tokens: ReadonlyArray<string>) {
    const path = this.#journalPath();
    if (!exists(path) || tokens.length === 0) return 0;
    const lower = tokens.map((t) => t.toLowerCase());
    return NodeFS.readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => lower.some((t) => l.toLowerCase().includes(t))).length;
  }

  previewErase(target: {
    readonly tokens: ReadonlyArray<string>;
    readonly from?: number;
    readonly to?: number;
  }) {
    return this.#matches(target).length + this.#journalMatches(target.tokens);
  }

  /** Permanent: incident content skips the trash. */
  erase(target: {
    readonly tokens: ReadonlyArray<string>;
    readonly from?: number;
    readonly to?: number;
  }) {
    const files = this.#matches(target);
    for (const file of files) NodeFS.rmSync(file.abs, { force: true });
    const path = this.#journalPath();
    const lower = target.tokens.map((t) => t.toLowerCase());
    let lines = 0;
    if (exists(path) && lower.length > 0) {
      const all = NodeFS.readFileSync(path, "utf8").split("\n");
      const kept = all.filter((l) => !lower.some((t) => l.toLowerCase().includes(t)));
      lines = all.length - kept.length;
      NodeFS.writeFileSync(path, kept.join("\n"));
    }
    return files.length + lines;
  }
}
