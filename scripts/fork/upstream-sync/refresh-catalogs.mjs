import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const [, , app, upstream] = process.argv;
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

function tessBrand(value) {
  if (Array.isArray(value)) return value.map(tessBrand);
  return typeof value === "string" ? value.replaceAll("T3 Code", "Tess") : value;
}

generate();
const english = `${directory}/en.json`;
const source = JSON.parse(NodeFS.readFileSync(english, "utf8"));
let original;
for (const path of paths) {
  const before = JSON.parse(git("show", `:${path}`));
  const after = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  if (!Object.keys(after).length) throw new Error(`Empty translations in ${path}.`);
  let translations;
  for (const [key, value] of Object.entries(after)) {
    if (Object.hasOwn(before, key)) {
      if (!NodeUtil.isDeepStrictEqual(before[key], value))
        throw new Error(`Review translations in ${path}.`);
      continue;
    }
    // A new screen can reuse a message that was only on a screen Tess removed.
    // The generator inserts English there. Recover the exact upstream translation.
    original ??= JSON.parse(git("show", `${upstream}:${english}`));
    translations ??= JSON.parse(git("show", `${upstream}:${path}`));
    if (!Object.hasOwn(source, key)) throw new Error(`Missing source message in ${path}.`);
    if (
      Object.hasOwn(translations, key) &&
      NodeUtil.isDeepStrictEqual(source[key], original[key])
    ) {
      after[key] = translations[key];
      continue;
    }
    // Changing the app name changes the message hash. Only move one unambiguous,
    // otherwise identical message and never overwrite a fork translation.
    const matches = Object.keys(original).filter(
      (old) =>
        !Object.hasOwn(source, old) &&
        !NodeUtil.isDeepStrictEqual(original[old], source[key]) &&
        NodeUtil.isDeepStrictEqual(tessBrand(original[old]), source[key]),
    );
    const [old] = matches;
    if (
      matches.length !== 1 ||
      Object.hasOwn(original, key) ||
      !Object.hasOwn(translations, old) ||
      !NodeUtil.isDeepStrictEqual(before[old], translations[old]) ||
      NodeUtil.isDeepStrictEqual(tessBrand(translations[old]), translations[old])
    )
      throw new Error(`Review translations in ${path}.`);
    after[key] = tessBrand(translations[old]);
  }
  if (translations) NodeFS.writeFileSync(path, JSON.stringify(after, null, 2) + "\n");
}
NodeChildProcess.execFileSync("vp", ["fmt", ...paths], { stdio: "inherit" });
generate("--check");
git("add", "--", ...paths);
