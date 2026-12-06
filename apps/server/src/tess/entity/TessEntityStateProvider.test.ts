// @effect-diagnostics nodeBuiltinImport:off -- tests synchronous filesystem helper behavior directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { emptyTessEntityPortableState } from "@t3tools/contracts";

import { appendChange } from "./TessEntityStore.ts";
import { prepareRestoredTessHome } from "./TessEntityStateProvider.ts";

describe("appendChange retention", () => {
  it("caps retained full-state changes so entity-store.json does not grow unboundedly", () => {
    let changes: ReadonlyArray<{
      readonly sequence: number;
      readonly generation: number;
      readonly hostId: string;
      readonly createdAt: string;
      readonly kind: "state";
      readonly state: typeof emptyTessEntityPortableState;
    }> = [];
    for (let i = 1; i <= 30; i += 1) {
      changes = appendChange(changes, {
        sequence: i,
        generation: 1,
        hostId: "host-a",
        createdAt: "2026-01-01T00:00:00.000Z",
        kind: "state",
        state: emptyTessEntityPortableState,
      });
    }
    expect(changes.length).toBeLessThanOrEqual(16);
    expect(changes.at(-1)?.sequence).toBe(30);
  });
});

describe("prepareRestoredTessHome", () => {
  it("preserves scratch directory and keeps at most one pre-migration backup across repeated restores", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-home-restore-"));
    try {
      const homeRoot = NodePath.join(root, "tess-home");
      NodeFS.mkdirSync(NodePath.join(homeRoot, "scratch"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "initial\n");

      prepareRestoredTessHome(homeRoot);
      expect(NodeFS.existsSync(NodePath.join(homeRoot, "scratch"))).toBe(true);

      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "replicated-1\n");
      prepareRestoredTessHome(homeRoot);
      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "replicated-2\n");
      prepareRestoredTessHome(homeRoot);

      const backups = NodeFS.readdirSync(root).filter((entry) =>
        entry.startsWith("tess-home.pre-migration"),
      );
      expect(backups).toHaveLength(1);
      expect(NodeFS.existsSync(NodePath.join(homeRoot, "scratch"))).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
