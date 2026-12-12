// oxlint-disable effecttsgo/node-builtin-import -- the test verifies SQLite files directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import {
  captureTessDatabaseSnapshot,
  createOwnerCapability,
  GenomeStore,
  MemoryStore,
  restoreTessDatabaseSnapshot,
  TessDatabase,
} from "../index.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-kernel-snapshot-test-"));
  dirs.push(dir);
  return dir;
};
const cleanup = () => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
};

it("moves every kernel table generically, including an unknown future table", () => {
  const sourceDir = tempDir();
  const targetDir = tempDir();
  const source = new TessDatabase(sourceDir);
  const target = new TessDatabase(targetDir);
  try {
    for (const db of [source, target]) {
      db.sql.exec(
        "CREATE TABLE mind_unknown_future (id TEXT PRIMARY KEY, payload TEXT NOT NULL, embedding BLOB) STRICT",
      );
    }
    const memory = new MemoryStore(source);
    const memoryId = memory.remember({
      text: "Krish prefers direct answers",
      kind: "semantic",
      scope: "owner",
      provenance: "test",
    });
    const genomeStore = new GenomeStore(source, createOwnerCapability());
    expect(genomeStore).toBeDefined();
    source.sql
      .prepare("INSERT INTO mind_unknown_future(id,payload,embedding) VALUES(?,?,?)")
      .run("future-1", "arrived without naming the table", Buffer.from([1, 2, 3]));

    const snapshot = captureTessDatabaseSnapshot(source);
    restoreTessDatabaseSnapshot(target, snapshot);

    expect(
      target.sql
        .prepare("SELECT payload,embedding FROM mind_unknown_future WHERE id='future-1'")
        .get(),
    ).toMatchObject({ payload: "arrived without naming the table" });
    expect(
      target.sql.prepare("SELECT id,text FROM memories WHERE id=?").get(memoryId),
    ).toMatchObject({
      id: memoryId,
      text: "Krish prefers direct answers",
    });
    expect(
      Number(target.sql.prepare("SELECT count(*) AS count FROM audit_ledger").get()?.count),
    ).toBe(1);
    expect(Number(target.sql.prepare("SELECT count(*) AS count FROM genomes").get()?.count)).toBe(
      1,
    );
    expect(
      target.sql
        .prepare("SELECT count(*) AS count FROM memory_fts WHERE memory_fts MATCH 'direct'")
        .get()?.count,
    ).toBe(1);
  } finally {
    source.close();
    target.close();
    cleanup();
  }
});

it("refuses a snapshot when the target kernel schema differs", () => {
  const source = new TessDatabase(tempDir());
  const target = new TessDatabase(tempDir());
  try {
    source.sql.exec("CREATE TABLE source_only_future (id TEXT PRIMARY KEY) STRICT");
    const snapshot = captureTessDatabaseSnapshot(source);
    expect(() => restoreTessDatabaseSnapshot(target, snapshot)).toThrow(/schema mismatch/i);
    expect(target.sql.prepare("SELECT count(*) AS count FROM memories").get()?.count).toBe(0);
  } finally {
    source.close();
    target.close();
    cleanup();
  }
});
