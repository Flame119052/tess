import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { TessBrowserError, TessBrowserService } from "./TessBrowserService.ts";
import { makeTessBrowserTools } from "./TessBrowserTools.ts";

const serviceWith = (overrides: Partial<TessBrowserService["Service"]> = {}) =>
  TessBrowserService.of({
    browserState: Effect.succeed({
      running: false,
      mode: "headless" as const,
      pid: null,
      activeTabId: null,
      tabs: [],
      lastAction: null,
      lastActionAt: null,
      lastError: null,
    }),
    excalidrawState: Effect.succeed({
      active: false,
      target: null,
      localUrl: null,
      title: null,
      theme: null,
      nodeCount: 0,
      linkCount: 0,
      revision: 0,
      fallbackReason: null,
      lastExportPaths: null,
      updatedAt: null,
      lastError: null,
    }),
    events: Stream.empty,
    executeBrowser: () => Effect.succeed({ ok: true }),
    executeExcalidraw: () => Effect.succeed({ ok: true }),
    closeBrowser: Effect.succeed({ closed: true }),
    closeExcalidraw: Effect.succeed({ closed: true }),
    ...overrides,
  });

const execute = (
  toolName: string,
  service: TessBrowserService["Service"],
  args: Readonly<Record<string, unknown>>,
) => {
  const tool = makeTessBrowserTools(service).find((candidate) => candidate.name === toolName);
  if (tool === undefined) throw new Error(`missing ${toolName}`);
  return tool
    .execute(args, { sessionId: "s", turnId: "t", callId: "c" })
    .pipe(Effect.map((result) => JSON.parse(result.output) as Record<string, unknown>));
};

describe("TessBrowserTools", () => {
  it.effect("advertises browser and diagram tools with explicit risk levels", () =>
    Effect.sync(() => {
      const tools = makeTessBrowserTools(serviceWith());
      expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.riskLevel]))).toMatchObject({
        browser_open: "reversible",
        browser_read: "read",
        browser_find: "read",
        browser_click: "destructive",
        browser_type: "destructive",
        browser_scroll: "reversible",
        browser_screenshot: "read",
        browser_close: "reversible",
        excalidraw_start: "reversible",
        excalidraw_add_node: "reversible",
        excalidraw_connect: "reversible",
        excalidraw_group: "reversible",
        excalidraw_update: "destructive",
        excalidraw_export: "read",
      });
    }),
  );

  it.effect("says snapshot changes come back in diff.changes, not the tree", () =>
    Effect.sync(() => {
      const tool = makeTessBrowserTools(serviceWith()).find(
        (candidate) => candidate.name === "browser_read",
      );
      expect(tool?.description).toContain("diff.changes");
    }),
  );

  it.effect("says find matches the accessible name and role separately", () =>
    Effect.sync(() => {
      const tool = makeTessBrowserTools(serviceWith()).find(
        (candidate) => candidate.name === "browser_find",
      );
      expect(tool?.description).toContain("accessible name");
      expect(tool?.description).toContain("role");
      expect(tool?.description).toContain("Save button");
    }),
  );

  it.effect("opens a page through the browser service", () =>
    Effect.gen(function* () {
      let command: unknown;
      const output = yield* execute(
        "browser_open",
        serviceWith({
          executeBrowser: (value) => {
            command = value;
            return Effect.succeed({ title: "Example", url: "https://example.com" });
          },
        }),
        { url: "https://example.com", newTab: true },
      );
      expect(command).toEqual({ action: "open", url: "https://example.com", newTab: true });
      expect(output.ok).toBe(true);
      expect(output.say).toBe("The page is open.");
    }),
  );

  it.effect("marks browser submission as a confirmed destructive action", () =>
    Effect.sync(() => {
      const tools = makeTessBrowserTools(serviceWith());
      const tool = tools.find((candidate) => candidate.name === "browser_type");
      expect(tool?.riskLevel).toBe("destructive");
      expect(tool?.describeConfirmation?.({ ref: "b1", submit: true })).toBe(
        "Type into b1 and submit it?",
      );
    }),
  );

  it.effect("returns service errors as tool errors instead of throwing", () =>
    Effect.gen(function* () {
      const output = yield* execute(
        "browser_read",
        serviceWith({
          executeBrowser: () =>
            Effect.fail(
              new TessBrowserError({ operation: "read", detail: "Start Tess's browser first" }),
            ),
        }),
        {},
      );
      expect(output.ok).toBe(false);
      expect(output.say).toContain("browser");
    }),
  );

  it.effect("returns the browser's stale-ref code to the agent", () =>
    Effect.gen(function* () {
      const output = yield* execute(
        "browser_click",
        serviceWith({
          executeBrowser: () =>
            Effect.fail(
              new TessBrowserError({
                operation: "click",
                detail: "The ref is stale.",
                code: "STALE_REF",
              }),
            ),
        }),
        { ref: "b1" },
      );
      expect(output).toMatchObject({ ok: false, code: "STALE_REF" });
    }),
  );
});
