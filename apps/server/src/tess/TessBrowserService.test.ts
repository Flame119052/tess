// oxlint-disable effecttsgo/node-builtin-import -- the integration fixture checks the chromium executable exists synchronously before building the test layer.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { TessBrowserService, layer as tessBrowserLayer } from "./TessBrowserService.ts";

const executable =
  process.env.TESS_CHROMIUM ??
  NodePath.join(
    NodeOS.homedir(),
    "Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  );

const layerConfig = ServerConfig.layerTest(process.cwd(), {
  // Short on purpose: Chromium's singleton socket path must stay under the OS limit.
  prefix: "t3tb-",
}).pipe(Layer.provide(NodeServices.layer));
const layerTest = tessBrowserLayer.pipe(Layer.provide(layerConfig));

it.layer(layerTest)("TessBrowserService", (it) => {
  if (NodeFS.existsSync(executable)) {
    it.effect("drives browser and Excalidraw commands through the service", () =>
      Effect.gen(function* () {
        const service = yield* TessBrowserService;
        yield* service.executeBrowser({ action: "start" });
        yield* service.executeBrowser({ action: "open", url: "about:blank" });
        const read = yield* service.executeBrowser({ action: "read" });
        expect(read).toHaveProperty("snapshotId");
        if (typeof read !== "object" || read === null || !("snapshotId" in read))
          throw new Error("Missing snapshot ID");
        const diff = yield* service.executeBrowser({
          action: "read",
          since: String(read.snapshotId),
        });
        expect(diff).toHaveProperty("diff.changes");
        const found = yield* service.executeBrowser({ action: "find", query: "missing" });
        expect(found).toMatchObject({ tree: "" });
        const stale = yield* service
          .executeBrowser({ action: "click", ref: "b999" })
          .pipe(Effect.catch((error) => Effect.succeed(error)));
        expect(stale).toMatchObject({ code: "STALE_REF" });
        const browserState = yield* service.browserState;
        expect(browserState.running).toBe(true);
        expect(browserState.tabs.length).toBeGreaterThan(0);

        const screenshot = yield* service.executeBrowser({ action: "screenshot" });
        expect(
          typeof screenshot === "object" &&
            screenshot !== null &&
            "path" in screenshot &&
            NodeFS.existsSync(String(screenshot.path)),
        ).toBe(true);

        yield* service.executeExcalidraw({
          action: "start",
          title: "Service integration",
          target: "local",
        });
        yield* service.executeExcalidraw({
          action: "add_node",
          id: "runtime",
          label: "Runtime",
          kind: "system",
        });
        const exported = yield* service.executeExcalidraw({ action: "export" });
        expect(
          typeof exported === "object" &&
            exported !== null &&
            "scene" in exported &&
            NodeFS.existsSync(String(exported.scene)),
        ).toBe(true);

        const board = yield* service.excalidrawState;
        expect(board.active).toBe(true);
        expect(board.nodeCount).toBe(1);
        expect(board.lastExportPaths?.scene).toContain("drawing.excalidraw");
      }),
    );
  }
});
