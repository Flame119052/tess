import * as NodeFSP from "node:fs/promises";

const migrations = await NodeFSP.readdir(
  new URL("../apps/server/src/persistence/Migrations/", import.meta.url),
);
const ids = migrations.flatMap((name) => {
  const match = /^(\d+)_\w+\.ts$/.exec(name);
  return match === null ? [] : [Number(match[1])];
});
const version = process.env.VERSION;
if (!version || ids.length === 0)
  throw new Error("Missing release version or database migrations.");
await NodeFSP.writeFile(
  "release-assets/cli-metadata.json",
  JSON.stringify({ version, databaseMigration: Math.max(...ids) }) + "\n",
);
