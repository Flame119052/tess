import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const [, , dir, base, upstream] = process.argv;
function git(...args) {
  return NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}
const local = (name) => NodePath.join(dir, name);
const paths = (text) => new Set(text.split("\0").filter(Boolean));
const diff = (a, b, ...rules) =>
  paths(git("diff", "--no-renames", "--name-only", "-z", a, b, "--", ...rules));
const common = git("merge-base", base, upstream).trim();
const incoming = diff(common, upstream);
const registry = "apps/server/src/persistence/Migrations.ts";
function migrationHistory(ref) {
  if (!git("ls-tree", ref, "--", registry)) return [];
  const source = git("show", ref + ":" + registry);
  const entries = source.split("const migrationEntries = [")[1]?.split("] as const;")[0];
  if (!entries) throw new Error("Unknown migration registry format.");
  const cleaned = entries.replace(/\/\/[^\n]*/g, "");
  const entryPattern =
    /\[\s*(\d+)\s*,\s*"(\w+)"\s*,\s*(?:Migration(\d+)|\(\)\s*=>\s*import\("\.\/Migrations\/(\d+)_(\w+)\.ts"\))\s*,?\s*\]\s*,?/g;
  const history = [];
  let cursor = 0;
  for (const row of cleaned.matchAll(entryPattern)) {
    if (cleaned.slice(cursor, row.index).trim())
      throw new Error("Check migration order and registration before publishing.");
    cursor = row.index + row[0].length;
    const id = Number(row[1]);
    const name = row[2];
    const targetId = Number(row[3] ?? row[4]);
    if (id !== targetId || (row[5] && row[5] !== name) || id <= (history.at(-1)?.id ?? 0))
      throw new Error("Check migration order and registration before publishing.");
    history.push({ id, name });
  }
  if (cleaned.slice(cursor).trim())
    throw new Error("Check migration order and registration before publishing.");
  if (!history.length) throw new Error("Unknown migration registry format.");
  return history;
}
const expected = [];
const moves = [];
if (incoming.has(registry)) {
  const original = migrationHistory(common);
  const next = migrationHistory(upstream);
  if (!NodeUtil.isDeepStrictEqual(original, next.slice(0, original.length)))
    throw new Error("Upstream rewrote migration history.");
  expected.push(...migrationHistory(base));
  const file = (id, name) =>
    `apps/server/src/persistence/Migrations/${String(id).padStart(3, "0")}_${name}.ts`;
  for (const { id, name } of next.slice(original.length)) {
    if (expected.some((entry) => entry.name === name))
      throw new Error("A new migration reuses an existing name.");
    const target = (expected.at(-1)?.id ?? 0) + 1;
    expected.push({ id: target, name });
    if (id === target) continue;
    const from = file(id, name);
    const to = file(target, name);
    if (
      !git("ls-tree", upstream, "--", from).startsWith("100644 blob ") ||
      git("ls-tree", base, "--", from, to) ||
      git("ls-tree", common, "--", from) ||
      git("ls-tree", upstream, "--", to)
    )
      throw new Error("Review the new migration files before renumbering.");
    moves.push({ from, to, id: target });
  }
}

// The resolver sees the final filenames when reconciling registry imports and upgrade tests.
if (process.argv[5] === "--stage-migrations") {
  for (const { from, to } of moves) git("mv", "--", from, to);
  process.exit(0);
}
const tree = git("write-tree").trim();
const changed = diff(base, tree);
const differs = diff(upstream, tree);
const deleted = paths(
  git("diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", base, tree),
);
const rules = NodeFS.readFileSync(local("FORK-MAP.md"), "utf8")
  .split("<!-- sync-paths:start -->")[1]
  .split("<!-- sync-paths:end -->")[0]
  .split("\n")
  .filter((line) => line && !line.startsWith("```"));
if (!rules.length) throw new Error("Empty fork map.");
const reserved = diff(common, upstream, ...rules);
const policy = paths(NodeFS.readFileSync(local("policy-paths"), "utf8"));
const report = local("agent-workspace/.sync-result.json");
const omitted = new Map();
if (NodeFS.existsSync(report)) {
  for (const { path, reason } of JSON.parse(NodeFS.readFileSync(report, "utf8")).omissions ?? []) {
    if (
      !policy.has(path) ||
      !["hosted-connect", "upstream-distribution", "upstream-feedback"].includes(reason) ||
      changed.has(path)
    )
      throw new Error("Only an identified, fully excluded integration can be omitted.");
    omitted.set(path, reason);
  }
}
const regenerated = (path) =>
  (path === "pnpm-lock.yaml" && NodeFS.existsSync(local("refresh-lockfile"))) ||
  (path === "apps/server/src/provider/agentContextBudget.json" &&
    NodeFS.existsSync(local("refresh-budget"))) ||
  (NodeFS.existsSync(local("refresh-catalogs")) &&
    NodeFS.readFileSync(local("refresh-catalogs"), "utf8")
      .split("\n")
      .some((app) => app && path.startsWith(`${app}/src/i18n/translations/`)));
const blocked = [];
for (const app of ["server", "desktop", "mobile", "web"]) {
  const path = `apps/${app}/package.json`;
  if (!incoming.has(path) || !git("ls-tree", base, "--", path)) continue;
  const previous = JSON.parse(git("show", `${base}:${path}`));
  const merged = JSON.parse(git("show", `${tree}:${path}`));
  const identity = ["private", "name", "bin", "repository", "productName"];
  if (identity.some((key) => !NodeUtil.isDeepStrictEqual(previous[key], merged[key])))
    throw new Error(`Review the Tess package identity in ${path} before publishing.`);
}
const adapted = new Map();
if (incoming.has(registry)) {
  const merged = migrationHistory(tree);
  if (!NodeUtil.isDeepStrictEqual(merged, expected)) blocked.push(registry);
  for (const { from, to, id } of moves) {
    const fileName = NodePath.basename(to);
    const staticRegistration = `import Migration${String(id).padStart(4, "0")} from "./Migrations/${fileName}";`;
    const lazyRegistration = `() => import("./Migrations/${fileName}")`;
    const registrySource = git("show", tree + ":" + registry);
    if (
      (!registrySource.split("\n").includes(staticRegistration) &&
        !registrySource.includes(lazyRegistration)) ||
      git("ls-tree", tree, "--", from) ||
      git("ls-tree", tree, "--", to) !== git("ls-tree", upstream, "--", from).replace(from, to)
    ) {
      blocked.push(from);
      continue;
    }
    adapted.set(from, to);
    incoming.add(to);
  }
}
for (const suffix of ["ts", "test.ts"]) {
  const from = `apps/desktop/src/app/DesktopClerk.${suffix}`;
  const to = `apps/desktop/src/app/DesktopAppLinks.${suffix}`;
  if (reserved.has(from) && changed.has(to) && git("ls-tree", base, "--", to)) {
    adapted.set(from, to);
    incoming.add(to);
  }
}
const files = new Map();
for (const path of new Set([...incoming, ...changed])) {
  if (!incoming.has(path) && !regenerated(path)) blocked.push(path);
  else if (!differs.has(path)) files.set(path, changed.has(path) ? "included" : "already present");
  else if (deleted.has(path)) blocked.push(path);
  else if (changed.has(path)) files.set(path, regenerated(path) ? "regenerated" : "adapted");
  else if (adapted.has(path)) files.set(path, `adapted in ${adapted.get(path)}`);
  else if (reserved.has(path)) files.set(path, "excluded by fork map");
  else if (omitted.has(path)) files.set(path, omitted.get(path));
  else if (regenerated(path)) files.set(path, "regenerated without changes");
  else blocked.push(path);
}
if (blocked.length) {
  NodeFS.writeFileSync(local("blocked"), blocked.join("\0") + "\0");
  throw new Error("A file was silently dropped or changed outside the upstream range.");
}
const range = `${base}..${upstream}`;
const commits = git("rev-list", range).trim().split("\n").filter(Boolean);
const records = git(
  "log",
  "--diff-merges=first-parent",
  "--no-renames",
  "--format=%x00%H",
  "-z",
  "--name-only",
  range,
);
const changes = new Map();
for (const record of records.slice(1).split("\0\0")) {
  const [id, ...names] = record.split("\0");
  changes.set(
    id,
    names.filter(Boolean).map((name) => name.replace(/^\n/, "")),
  );
}
if (changes.size !== commits.length || commits.some((id) => !changes.has(id)))
  throw new Error("Incomplete upstream history.");
const summary = new Map();
for (const result of files.values()) summary.set(result, (summary.get(result) ?? 0) + 1);
NodeFS.writeFileSync(
  local("upstream-report.json"),
  JSON.stringify(
    {
      base,
      upstream,
      tree,
      files: Object.fromEntries(files),
      commits: commits.map((id) => ({
        id,
        paths: changes
          .get(id)
          .map((path) => ({ path, result: files.get(path) ?? "superseded upstream" })),
      })),
    },
    null,
    2,
  ) + "\n",
);
if (process.env.GITHUB_STEP_SUMMARY)
  NodeFS.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Reviewed ${commits.length} upstream commits`,
      "",
      ...Array.from(summary, ([status, count]) => `- ${count} files ${status}`),
      "",
      "Download the upstream report for the exact commits and files.",
      "",
    ].join("\n"),
  );
