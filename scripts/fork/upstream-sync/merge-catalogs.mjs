import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

function git(...args) {
  return NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

// Keep the formatter's original multiline entries. The merge runs before dependencies exist.
function catalog(oid) {
  const text = git("cat-file", "blob", oid);
  if (text === "{}\n") return new Map();
  if (!text.startsWith("{\n") || !text.endsWith("\n}\n")) return;
  const entries = new Map();
  for (const line of text.slice(2, -3).split(/,\n(?=  "[a-f0-9]{16}": )/)) {
    const match = /^  "([a-f0-9]{16})": /.exec(line);
    if (!match || entries.has(match[1])) return;
    entries.set(match[1], { line, value: JSON.parse(line.slice(match[0].length)) });
  }
  return entries;
}

function merge(ancestor, fork, upstream) {
  if (!ancestor || !fork || !upstream) return;
  const result = new Map(fork);
  for (const key of new Set([...ancestor.keys(), ...upstream.keys()])) {
    const base = ancestor.get(key)?.value;
    const ours = fork.get(key)?.value;
    const theirs = upstream.get(key)?.value;
    if (NodeUtil.isDeepStrictEqual(theirs, base) || NodeUtil.isDeepStrictEqual(theirs, ours))
      continue;
    if (!NodeUtil.isDeepStrictEqual(ours, base)) return;
    if (upstream.has(key)) result.set(key, upstream.get(key));
    else result.delete(key);
  }
  const lines = Array.from(result.values(), (entry) => entry.line);
  return lines.length ? `{\n${lines.join(",\n")}\n}\n` : "{}\n";
}

// T3 regularly changes the version beside Tess's private flag. Only copy a pure version bump.
function mergeVersion(stages) {
  const [ancestor, fork, upstream] = ["1", "2", "3"].map((stage) =>
    JSON.parse(git("cat-file", "blob", stages.get(stage))),
  );
  const { version } = upstream;
  if (
    typeof version !== "string" ||
    fork.version !== ancestor.version ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !NodeUtil.isDeepStrictEqual({ ...ancestor, version }, upstream)
  )
    return;
  return JSON.stringify({ ...fork, version }, null, 2) + "\n";
}

const files = new Map();
for (const record of git("ls-files", "--unmerged", "-z", "--", "apps").split("\0")) {
  const match =
    /^100644 ([0-9a-f]+) ([123])\t(apps\/server\/package\.json|apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[a-zA-Z-]+\.json)$/.exec(
      record,
    );
  if (!match) continue;
  const [, oid, stage, path] = match;
  if (!files.has(path)) files.set(path, new Map());
  files.get(path).set(stage, oid);
}
for (const [path, stages] of files) {
  if (stages.size !== 3 || !NodeFS.lstatSync(path).isFile()) continue;
  const merged =
    path === "apps/server/package.json"
      ? mergeVersion(stages)
      : merge(catalog(stages.get("1")), catalog(stages.get("2")), catalog(stages.get("3")));
  if (merged === undefined) continue;
  NodeFS.writeFileSync(path, merged);
  git("add", "--", path);
}
