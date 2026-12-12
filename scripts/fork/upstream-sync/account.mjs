import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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
const tree = git("write-tree").trim();
const common = git("merge-base", base, upstream).trim();
const incoming = diff(common, upstream);
const changed = diff(base, tree);
const differs = diff(upstream, tree);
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
  (NodeFS.existsSync(local("refresh-catalogs")) &&
    NodeFS.readFileSync(local("refresh-catalogs"), "utf8")
      .split("\n")
      .some((app) => app && path.startsWith(`${app}/src/i18n/translations/`)));
const blocked = [];
const files = new Map();
for (const path of new Set([...incoming, ...changed])) {
  if (!incoming.has(path) && !regenerated(path)) blocked.push(path);
  else if (!differs.has(path)) files.set(path, changed.has(path) ? "included" : "already present");
  else if (changed.has(path)) files.set(path, "adapted");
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
