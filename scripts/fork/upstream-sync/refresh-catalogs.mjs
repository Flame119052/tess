import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const app = process.argv[2];
if (!["apps/desktop", "apps/web", "apps/mobile"].includes(app)) throw new Error("Unknown app.");

function git(...args) {
  return NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

const directory = `${app}/src/i18n/translations`;
const paths = git("ls-files", "-z", "--", `${directory}/*.json`).split("\0").filter(Boolean);
if (
  !paths.includes(`${directory}/en.json`) ||
  paths.some((path) => !NodeFS.lstatSync(path).isFile())
)
  throw new Error("Missing or invalid translation catalogs.");
const generate = (...args) =>
  NodeChildProcess.execFileSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", ...args],
    {
      cwd: app,
      env: { ...process.env, GT_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
    },
  );

// The fork may have removed a screen which still uses a message upstream. Only drop stale
// keys and reorder existing entries. A missing or altered translation needs a real fix.
generate();
for (const path of paths) {
  const before = JSON.parse(git("show", `:${path}`));
  const after = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  if (
    !Object.keys(after).length ||
    Object.entries(after).some(
      ([key, value]) =>
        !Object.hasOwn(before, key) || !NodeUtil.isDeepStrictEqual(before[key], value),
    )
  )
    throw new Error(`Review translations in ${path}.`);
}
NodeChildProcess.execFileSync("vp", ["fmt", ...paths], { stdio: "inherit" });
generate("--check");
git("add", "--", ...paths);
