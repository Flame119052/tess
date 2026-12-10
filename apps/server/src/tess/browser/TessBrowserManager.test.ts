import { describe, expect, it } from "@effect/vitest";

import {
  diffSnapshotLines,
  findSnapshotEntries,
  snapshotEntryMatches,
  type SnapshotEntry,
} from "./TessBrowserManager.ts";

const entry = (
  overrides: Partial<SnapshotEntry> & Pick<SnapshotEntry, "role" | "name">,
): SnapshotEntry => ({
  line: "",
  depth: 0,
  value: "",
  ...overrides,
});

describe("TessBrowserManager snapshot diff", () => {
  it("reports a row inserted at the top as an insert, not as every later line changing", () => {
    const before = ["[b1] button Save", "paragraph Before"];
    const after = ["heading Dashboard", "[b1] button Save", "paragraph Before"];
    expect(diffSnapshotLines(before, after)).toEqual([
      { type: "insert", index: 0, before: "", after: "heading Dashboard" },
    ]);
  });

  it("reports a removed row as a delete", () => {
    const before = ["heading Dashboard", "[b1] button Save"];
    const after = ["[b1] button Save"];
    expect(diffSnapshotLines(before, after)).toEqual([
      { type: "delete", index: 0, before: "heading Dashboard" },
    ]);
  });

  it("reports a changed line as a delete plus an insert", () => {
    expect(diffSnapshotLines(["paragraph Before"], ["paragraph After"])).toEqual([
      { type: "delete", index: 0, before: "paragraph Before" },
      { type: "insert", index: 0, before: "", after: "paragraph After" },
    ]);
  });

  it("reports no changes for identical snapshots", () => {
    expect(diffSnapshotLines(["heading Dashboard"], ["heading Dashboard"])).toEqual([]);
  });
});

describe("TessBrowserManager find matching", () => {
  const save = entry({ role: "button", name: "Save", line: "[b1] button Save" });

  it.each(["Save", "Save button", "button Save", "SAVE  button", "save"])(
    "matches %j against the name and role separately",
    (query) => {
      expect(snapshotEntryMatches(save, query)).toBe(true);
    },
  );

  it("does not match an unrelated query", () => {
    expect(snapshotEntryMatches(save, "Cancel")).toBe(false);
    expect(snapshotEntryMatches(save, "Save cancel")).toBe(false);
  });

  it("matches a role-only query", () => {
    expect(snapshotEntryMatches(save, "button")).toBe(true);
  });
});

describe("TessBrowserManager find context", () => {
  it("keeps every ancestor past the six-level printed indent cap", () => {
    const entries: SnapshotEntry[] = [];
    for (let depth = 0; depth <= 9; depth++) {
      entries.push(
        entry({
          depth,
          role: depth === 9 ? "button" : "region",
          name: depth === 9 ? "Save" : `Level ${depth}`,
          line: `L${depth}`,
        }),
      );
    }
    const found = findSnapshotEntries(entries, "Save");
    expect(found.map((foundEntry) => foundEntry.name)).toEqual([
      "Level 0",
      "Level 1",
      "Level 2",
      "Level 3",
      "Level 4",
      "Level 5",
      "Level 6",
      "Level 7",
      "Level 8",
      "Save",
    ]);
    // Ancestor selection follows the tree depth, not the capped printed indent.
    expect(found).toHaveLength(10);
  });

  it("returns only the match and its ancestors, not siblings", () => {
    const entries = [
      entry({ depth: 0, role: "main", name: "Page", line: "main Page" }),
      entry({ depth: 1, role: "button", name: "Save", line: "button Save" }),
      entry({ depth: 1, role: "paragraph", name: "Before", line: "paragraph Before" }),
    ];
    expect(findSnapshotEntries(entries, "Save").map((foundEntry) => foundEntry.line)).toEqual([
      "main Page",
      "button Save",
    ]);
  });
});
