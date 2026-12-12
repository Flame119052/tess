// oxlint-disable effecttsgo/node-builtin-import -- the store under test is a synchronous file store.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { emptyTessEntityPortableState, TessEntityChange } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { appendChange, initialTessEntityStoredState, TessEntityStore } from "./TessEntityStore.ts";

// The part of the document a build from before the change files decodes.
const decodeAsOlderBuild = Schema.decodeUnknownSync(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    highestGeneration: Schema.Number,
    changes: Schema.Array(TessEntityChange),
  }),
);

const directories: string[] = [];
const storePath = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-entity-store-"));
  directories.push(directory);
  return NodePath.join(directory, "entity", "entity-store.json");
};
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const fallback = initialTessEntityStoredState({
  localHostId: "imac",
  nowIso: "2026-12-11T00:00:00.000Z",
});

const change = (sequence: number, artifactBytes: number): TessEntityChange => ({
  sequence,
  generation: 1,
  hostId: "imac",
  createdAt: `2026-12-11T00:00:${String(sequence).padStart(2, "0")}.000Z`,
  kind: "state",
  state: {
    ...emptyTessEntityPortableState,
    artifacts: [
      {
        path: "traces.jsonl",
        sha256: String(sequence),
        bytesBase64: "A".repeat(artifactBytes),
        updatedAt: "2026-12-11T00:00:00.000Z",
      },
    ],
  },
});

const host = {
  hostId: "vps",
  environmentId: null,
  kind: "vps" as const,
  label: "vps",
  urls: [],
  capabilities: {
    microphone: false,
    camera: false,
    screen: false,
    touchId: false,
    localModels: false,
    foregroundComputerControl: false,
    backgroundWorkspace: false,
    visibleBrowser: false,
    headlessBrowser: false,
    workers: false,
  },
  lastSeenAt: null,
  stateVersion: 0,
  reachable: true,
};

describe("TessEntityStore", () => {
  it("keeps the document small however large the retained changes are", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    for (let sequence = 1; sequence <= 20; sequence++) {
      store.update(fallback, (state) => ({
        ...state,
        changes: appendChange(state.changes, change(sequence, 1_000_000)),
      }));
    }
    expect(NodeFS.statSync(path).size).toBeLessThan(64 * 1024);
    expect(NodeFS.readdirSync(store.changesDirectory)).toHaveLength(16);

    const reopened = new TessEntityStore(path, { flushDirectory: false }).read(fallback);
    expect(reopened.changes.map((retained) => retained.sequence)).toEqual(
      Array.from({ length: 16 }, (_, index) => index + 5),
    );
    expect(reopened.changes.at(-1)?.state.artifacts[0]?.bytesBase64).toHaveLength(1_000_000);
  });

  it("writes nothing when only heartbeat bookkeeping changes", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    store.write({ ...fallback, hosts: [host] });
    const written = NodeFS.statSync(path).ino;
    for (let beat = 0; beat < 10; beat++) {
      store.update(fallback, (state) => ({
        ...state,
        hosts: [
          {
            ...host,
            lastSeenAt: `2026-12-11T00:00:${String(beat).padStart(2, "0")}.000Z`,
            reachable: beat % 2 === 0,
            lastStateSyncAt: `2026-12-11T00:00:${String(beat).padStart(2, "0")}.000Z`,
            resources: {
              cpuPercent: beat,
              memoryPercent: beat,
              load1: beat,
              load5: beat,
              load15: beat,
              sampledAt: "2026-12-11T00:00:00.000Z",
            },
          },
        ],
      }));
    }
    expect(NodeFS.statSync(path).ino).toBe(written);
    expect(store.read(fallback).hosts[0]?.lastSeenAt).toBe("2026-12-11T00:00:09.000Z");

    store.update(fallback, (state) => ({ ...state, highestGeneration: 3 }));
    expect(NodeFS.statSync(path).ino).not.toBe(written);
    const reopened = new TessEntityStore(path, { flushDirectory: false }).read(fallback);
    expect(reopened.highestGeneration).toBe(3);
    expect(reopened.hosts[0]?.lastSeenAt).toBe("2026-12-11T00:00:09.000Z");
  });

  it("shrinks a store written by an older build the first time it loads", () => {
    const path = storePath();
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    const changes = Array.from({ length: 3 }, (_, index) => change(index + 1, 200_000));
    NodeFS.writeFileSync(
      path,
      `${JSON.stringify({ ...fallback, hosts: [host], changes }, null, 2)}\n`,
    );
    const legacySize = NodeFS.statSync(path).size;

    const loaded = new TessEntityStore(path, { flushDirectory: false }).read(fallback);
    expect(loaded.changes).toEqual(changes);
    expect(NodeFS.statSync(path).size).toBeLessThan(legacySize / 100);

    const reopened = new TessEntityStore(path, { flushDirectory: false }).read(fallback);
    expect(reopened.changes).toEqual(changes);
    expect(reopened.hosts).toEqual([host]);
  });

  it("writes a document that a build from before the split still decodes", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    store.write({ ...fallback, hosts: [host], highestGeneration: 4, changes: [change(1, 10)] });
    const olderBuildView = decodeAsOlderBuild(JSON.parse(NodeFS.readFileSync(path, "utf8")));
    expect(olderBuildView).toEqual({ schemaVersion: 1, highestGeneration: 4, changes: [] });
  });

  it("drops a change whose file went missing and removes files nothing names", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    store.write({ ...fallback, changes: [change(1, 10), change(2, 10)] });
    NodeFS.rmSync(NodePath.join(store.changesDirectory, "1.json"));
    NodeFS.writeFileSync(NodePath.join(store.changesDirectory, "9.json"), "{}");

    const reopened = new TessEntityStore(path, { flushDirectory: false });
    expect(reopened.read(fallback).changes.map((retained) => retained.sequence)).toEqual([2]);
    expect(NodeFS.readdirSync(reopened.changesDirectory)).toEqual(["2.json"]);
  });

  it("rewrites a change replaced at the same sequence, even with the same metadata", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    const original = change(1, 10);
    store.write({ ...fallback, changes: [original] });
    const replacement = { ...original, state: change(1, 20).state };
    store.write({ ...fallback, highestGeneration: 2, changes: [replacement] });

    const reopened = new TessEntityStore(path, { flushDirectory: false }).read(fallback);
    expect(reopened.changes).toEqual([replacement]);
  });

  it("clears change files left behind by a downgrade and return", () => {
    const path = storePath();
    const store = new TessEntityStore(path, { flushDirectory: false });
    store.write({ ...fallback, changes: [change(1, 10), change(2, 10)] });
    // An older build rewrites the document with its changes inline and never sees the files.
    NodeFS.writeFileSync(path, JSON.stringify({ ...fallback, changes: [change(3, 10)] }));

    const reopened = new TessEntityStore(path, { flushDirectory: false });
    expect(reopened.read(fallback).changes.map((retained) => retained.sequence)).toEqual([3]);
    expect(NodeFS.readdirSync(reopened.changesDirectory)).toEqual(["3.json"]);
  });
});
