// @effect-diagnostics nodeBuiltinImport:off -- real-browser integration fixtures probe the chromium executable and artifact folders synchronously before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { TessBrowserManager } from "./browser/TessBrowserManager.ts";
import { ExcalidrawSkill } from "./excalidraw/ExcalidrawSkill.ts";

const executable =
  process.env.TESS_CHROMIUM ??
  NodePath.join(
    NodeOS.homedir(),
    "Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  );

describe.skipIf(!NodeFS.existsSync(executable))("Tess browser real Chromium", () => {
  it("keeps refs across reads and reports detached controls as stale", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-browser-refs-"));
    const browser = new TessBrowserManager({ mode: "headless", stateRoot: root, executable });
    try {
      await browser.start();
      await browser.evaluate("document.body.innerHTML = '<button id=target>Original</button>'");
      const first = await browser.read();
      const ref = first.tree.match(/\[(b\d+)\] button Original/)?.[1];
      expect(ref).toBeDefined();
      const second = await browser.read();
      expect(second.tree).toContain(`[${ref}] button Original`);
      await browser.click(ref!);
      await browser.evaluate(
        "document.querySelector('#target').replaceWith(document.querySelector('#target').cloneNode(true))",
      );
      await expect(browser.click(ref!)).rejects.toMatchObject({ code: "STALE_REF" });
    } finally {
      await browser.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("renders and exports a local Excalidraw board", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-browser-real-"));
    const browser = new TessBrowserManager({
      mode: "headless",
      stateRoot: NodePath.join(root, "state"),
      executable,
    });
    const drawing = new ExcalidrawSkill(browser, NodePath.join(root, "exports"));
    try {
      const board = await drawing.startBoard({
        title: "Tess architecture",
        theme: "light",
        target: "local",
      });
      expect(board.target).toBe("local");
      for (const [id, label] of [
        ["voice", "Voice pipeline"],
        ["runtime", "Fast runtime"],
        ["browser", "Browser"],
      ] as const) {
        await drawing.addNode({ id, label, kind: "concept" });
        await browser.evaluate(
          "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))",
        );
      }
      await drawing.connect({ from: "voice", to: "runtime" });
      const exported = await drawing.export();
      expect(exported.scene.endsWith("drawing.excalidraw")).toBe(true);
    } finally {
      await drawing.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
