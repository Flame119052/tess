// @effect-diagnostics nodeBuiltinImport:off -- tests synchronous filesystem helper behavior directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { prepareRestoredTessHome } from "./TessEntityStateProvider.ts";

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
