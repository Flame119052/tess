import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await NodeFSP.readFile(NodePath.join(root, "manifest.json"), "utf8"));
if (manifest.manifest_version !== 3) throw new Error("manifest_version must be 3");
for (const file of ["background.js", "popup.js", "scripts/build.mjs"]) {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    ["--check", NodePath.join(root, file)],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
}
