// @effect-diagnostics nodeBuiltinImport:off -- real-browser integration fixtures probe the chromium executable and artifact folders synchronously before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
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
  it("finds controls and returns only changes since a snapshot", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-browser-find-"));
    const browser = new TessBrowserManager({ mode: "headless", stateRoot: root, executable });
    try {
      await browser.start();
      await browser.evaluate(
        "document.body.innerHTML = '<main><h1>Dashboard</h1><button>Save</button><p>Before</p></main>'",
      );
      const initial = await browser.read();
      const found = await browser.find("Save");
      expect(found.tree).toContain("button Save");
      expect(found.tree).not.toContain("Before");
      await browser.evaluate("document.querySelector('p').textContent = 'After'");
      const changed = await browser.read({ since: initial.snapshotId });
      expect(changed.diff?.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ before: expect.stringContaining("Before") }),
          expect.objectContaining({ after: expect.stringContaining("After") }),
        ]),
      );
    } finally {
      await browser.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("invalidates refs when an inactive tab navigates", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-browser-navigation-"));
    let navigated!: () => void;
    const navigation = new Promise<void>((resolve) => {
      navigated = resolve;
    });
    const server = NodeHttp.createServer((_request, response) => {
      response.end("<!doctype html><title>New page</title><button>New</button>");
      navigated();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture server did not bind");
    const browser = new TessBrowserManager({ mode: "headless", stateRoot: root, executable });
    try {
      await browser.start();
      await browser.evaluate("document.body.innerHTML = '<button>Original</button>'");
      const first = await browser.read();
      const ref = first.tree.match(/\[(b\d+)\] button Original/)?.[1];
      expect(ref).toBeDefined();
      const firstTab = browser.activeTab!;
      await browser.newTab();
      await browser.evaluateInTab(firstTab, `location.href = 'http://127.0.0.1:${address.port}/'`);
      await navigation;
      await browser.switchTab(firstTab);
      await expect(browser.click(ref!)).rejects.toMatchObject({ code: "STALE_REF" });
    } finally {
      await browser.close();
      server.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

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
      const firstTab = browser.activeTab!;
      await browser.newTab();
      await browser.switchTab(firstTab);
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
