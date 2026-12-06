import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const dist = NodePath.join(root, "dist");
await NodeFSP.rm(dist, { recursive: true, force: true });
await NodeFSP.mkdir(dist, { recursive: true });
for (const file of ["manifest.json", "background.js", "popup.html", "popup.js"]) {
  await NodeFSP.cp(NodePath.join(root, file), NodePath.join(dist, file));
}
console.log(`Built Tess Browser Bridge in ${dist}`);
