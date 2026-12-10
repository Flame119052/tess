import type { TessBrowserCommandRequest, TessExcalidrawCommandRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { TessBrowserError, TessBrowserService } from "./TessBrowserService.ts";

const isTessBrowserError = Schema.is(TessBrowserError);
import * as TessToolRegistry from "./TessToolRegistry.ts";

type JsonSchema = {
  readonly type: "object";
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required?: ReadonlyArray<string>;
  readonly additionalProperties: false;
};

const schema = (
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  additionalProperties: false,
});

const text = (args: Readonly<Record<string, unknown>>, key: string) => {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`${key} is required.`);
  return value.trim();
};

const optionalText = (args: Readonly<Record<string, unknown>>, key: string) => {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

const respond = (data: unknown, say?: string) => ({
  output: JSON.stringify(say === undefined ? { ok: true, data } : { ok: true, say, data }),
});

const run = <A, E>(
  effect: Effect.Effect<A, E>,
  encode: (value: A) => { readonly data: unknown; readonly say?: string },
) =>
  effect.pipe(
    Effect.map((value) => {
      const encoded = encode(value);
      return respond(encoded.data, encoded.say);
    }),
    Effect.catch((error) =>
      Effect.succeed({
        output: JSON.stringify({
          ok: false,
          say: error instanceof Error ? error.message : "I couldn't do that.",
          ...(isTessBrowserError(error) && error.code ? { code: error.code } : {}),
        }),
        isError: true,
      }),
    ),
  );

const browserCommand = (
  service: TessBrowserService["Service"],
  command: TessBrowserCommandRequest,
  say: string,
) =>
  run(service.executeBrowser(command), (data) => ({
    data,
    say,
  }));

const excalidrawCommand = (
  service: TessBrowserService["Service"],
  command: TessExcalidrawCommandRequest,
  say: string,
) =>
  run(service.executeExcalidraw(command), (data) => ({
    data,
    say,
  }));

export const makeTessBrowserTools = (
  service: TessBrowserService["Service"],
): ReadonlyArray<TessToolRegistry.TessToolDefinition> => [
  {
    name: "browser_open",
    description:
      "Open a page in Tess's private Chromium browser. Returns the active tab and page title after load.",
    parameters: schema(
      {
        url: { type: "string", description: "HTTP or HTTPS URL to open." },
        newTab: {
          type: "boolean",
          description: "Open in a new tab instead of replacing the active tab.",
        },
      },
      ["url"],
    ),
    riskLevel: "reversible",
    execute: (args) =>
      browserCommand(
        service,
        { action: "open", url: text(args, "url"), newTab: args.newTab === true },
        "The page is open.",
      ),
  },
  {
    name: "browser_read",
    description:
      "Read the active page as a compact accessibility tree with refs. Pass since with a previous snapshot ID to get only the changes since that snapshot in diff.changes (tree is empty in that case); each change is marked type insert or delete.",
    parameters: schema({
      since: { type: "string", description: "Previous snapshot ID for a diff." },
    }),
    riskLevel: "read",
    execute: (args) => {
      const since = optionalText(args, "since");
      return run(
        service.executeBrowser({ action: "read", ...(since ? { since } : {}) }),
        (data) => ({
          data,
          say: "I read the page.",
        }),
      );
    },
  },
  {
    name: "browser_find",
    description:
      "Find page elements matching a text query and return their refs with context. Matching is case-insensitive against each element's accessible name and role separately, so 'Save', 'Save button', and 'button Save' all find a button named Save.",
    parameters: schema(
      {
        query: {
          type: "string",
          description:
            "Text to find on the active page, matched against accessible name and role (e.g. 'Save button').",
        },
      },
      ["query"],
    ),
    riskLevel: "read",
    execute: (args) =>
      run(service.executeBrowser({ action: "find", query: text(args, "query") }), (data) => ({
        data,
        say: "I searched the page.",
      })),
  },
  {
    name: "browser_click",
    description:
      "Click an interactive element ref from browser_read. This may submit forms or navigate, so it requires confirmation.",
    parameters: schema({ ref: { type: "string", description: "Interactive ref like b3." } }, [
      "ref",
    ]),
    riskLevel: "destructive",
    describeConfirmation: (args) =>
      `Click ${String(args.ref ?? "the selected control")} in Tess's browser?`,
    execute: (args) =>
      browserCommand(service, { action: "click", ref: text(args, "ref") }, "I clicked it."),
  },
  {
    name: "browser_type",
    description:
      "Type text into an editable element ref from browser_read. Setting submit true presses Enter and may submit a form, so it requires confirmation.",
    parameters: schema(
      {
        ref: { type: "string", description: "Editable ref like b4." },
        text: { type: "string", description: "Text to insert." },
        submit: { type: "boolean", description: "Press Enter after typing." },
      },
      ["ref", "text"],
    ),
    riskLevel: "destructive",
    describeConfirmation: (args) =>
      args.submit === true
        ? `Type into ${String(args.ref ?? "the field")} and submit it?`
        : `Type into ${String(args.ref ?? "the field")} in Tess's browser?`,
    execute: (args) =>
      browserCommand(
        service,
        {
          action: "type",
          ref: text(args, "ref"),
          text: text(args, "text"),
          submit: args.submit === true,
        },
        "I typed it.",
      ),
  },
  {
    name: "browser_scroll",
    description: "Scroll the active page in Tess's private Chromium browser.",
    parameters: schema(
      {
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number", description: "Pixels, default 550." },
      },
      ["direction"],
    ),
    riskLevel: "reversible",
    execute: (args) => {
      const direction = optionalText(args, "direction");
      if (
        direction !== "up" &&
        direction !== "down" &&
        direction !== "left" &&
        direction !== "right"
      ) {
        throw new Error("direction must be up, down, left, or right.");
      }
      return browserCommand(
        service,
        {
          action: "scroll",
          direction,
          ...(typeof args.amount === "number" ? { amount: args.amount } : {}),
        },
        "I scrolled the page.",
      );
    },
  },
  {
    name: "browser_screenshot",
    description: "Save a PNG screenshot of the active page and return its file path.",
    parameters: schema({}),
    riskLevel: "read",
    execute: () =>
      run(service.executeBrowser({ action: "screenshot" }), (data) => ({
        data,
        say: "I saved a screenshot.",
      })),
  },
  {
    name: "browser_close",
    description: "Close Tess's private Chromium browser and all of its tabs.",
    parameters: schema({}),
    riskLevel: "reversible",
    execute: () =>
      run(service.closeBrowser, (data) => ({
        data,
        say: "I closed Tess's browser.",
      })),
  },
  {
    name: "excalidraw_start",
    description:
      "Start a live Excalidraw board. Local is instant and private; auto tries the hosted editor and falls back to local.",
    parameters: schema(
      {
        title: { type: "string" },
        theme: { type: "string", enum: ["light", "dark"] },
        target: { type: "string", enum: ["local", "online", "auto"] },
      },
      ["title"],
    ),
    riskLevel: "reversible",
    execute: (args) => {
      const theme = optionalText(args, "theme") === "dark" ? "dark" : "light";
      const targetValue = optionalText(args, "target");
      const target = targetValue === "online" || targetValue === "auto" ? targetValue : "local";
      return excalidrawCommand(
        service,
        { action: "start", title: text(args, "title"), theme, target },
        "I started the diagram.",
      );
    },
  },
  {
    name: "excalidraw_add_node",
    description: "Add one spoken idea to the live diagram with a stable ID.",
    parameters: schema(
      {
        id: { type: "string" },
        label: { type: "string" },
        kind: { type: "string", enum: ["concept", "system", "decision", "action", "note"] },
        group: { type: "string" },
      },
      ["id", "label", "kind"],
    ),
    riskLevel: "reversible",
    execute: (args) => {
      const kindValue = text(args, "kind");
      if (!["concept", "system", "decision", "action", "note"].includes(kindValue)) {
        throw new Error("Invalid kind.");
      }
      return excalidrawCommand(
        service,
        {
          action: "add_node",
          id: text(args, "id"),
          label: text(args, "label"),
          kind: kindValue as "concept" | "system" | "decision" | "action" | "note",
          ...(optionalText(args, "group") ? { group: optionalText(args, "group")! } : {}),
        },
        "I added it to the diagram.",
      );
    },
  },
  {
    name: "excalidraw_connect",
    description: "Connect two existing diagram node IDs with a directed arrow.",
    parameters: schema(
      {
        from: { type: "string" },
        to: { type: "string" },
        label: { type: "string" },
      },
      ["from", "to"],
    ),
    riskLevel: "reversible",
    execute: (args) =>
      excalidrawCommand(
        service,
        {
          action: "connect",
          from: text(args, "from"),
          to: text(args, "to"),
          ...(optionalText(args, "label") ? { label: optionalText(args, "label")! } : {}),
        },
        "I connected them.",
      ),
  },
  {
    name: "excalidraw_group",
    description:
      "Put diagram nodes in a labeled group, replacing that group's previous membership.",
    parameters: schema(
      {
        id: { type: "string" },
        label: { type: "string" },
        nodeIds: { type: "array", items: { type: "string" } },
      },
      ["id", "label", "nodeIds"],
    ),
    riskLevel: "reversible",
    execute: (args) =>
      excalidrawCommand(
        service,
        {
          action: "group",
          id: text(args, "id"),
          label: text(args, "label"),
          nodeIds: Array.isArray(args.nodeIds)
            ? args.nodeIds.filter((id): id is string => typeof id === "string")
            : [],
        },
        "I grouped them.",
      ),
  },
  {
    name: "excalidraw_update",
    description:
      "Rename, restyle, regroup, or remove a diagram node. Removing a node requires confirmation.",
    parameters: schema(
      {
        id: { type: "string" },
        label: { type: "string" },
        kind: { type: "string", enum: ["concept", "system", "decision", "action", "note"] },
        group: { type: "string" },
        action: { type: "string", enum: ["edit", "remove"] },
      },
      ["id"],
    ),
    riskLevel: "destructive",
    describeConfirmation: (args) =>
      args.action === "remove"
        ? `Remove ${String(args.id ?? "that node")} from the diagram?`
        : `Update ${String(args.id ?? "that node")} on the diagram?`,
    execute: (args) => {
      if (args.action === "remove") {
        return excalidrawCommand(
          service,
          { action: "remove_node", id: text(args, "id") },
          "I removed it from the diagram.",
        );
      }
      const kindValue = optionalText(args, "kind");
      return excalidrawCommand(
        service,
        {
          action: "update_node",
          id: text(args, "id"),
          ...(optionalText(args, "label") ? { label: optionalText(args, "label")! } : {}),
          ...(kindValue === "concept" ||
          kindValue === "system" ||
          kindValue === "decision" ||
          kindValue === "action" ||
          kindValue === "note"
            ? { kind: kindValue }
            : {}),
          ...(optionalText(args, "group") ? { group: optionalText(args, "group")! } : {}),
        },
        "I updated the diagram.",
      );
    },
  },
  {
    name: "excalidraw_export",
    description: "Save the live diagram as editable Excalidraw JSON, SVG, and PNG files.",
    parameters: schema({}),
    riskLevel: "read",
    execute: () =>
      run(service.executeExcalidraw({ action: "export" }), (data) => ({
        data,
        say: "I exported the diagram.",
      })),
  },
];

export const layerTessBrowserToolRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* TessToolRegistry.TessToolRegistry;
    const service = yield* TessBrowserService;
    for (const tool of makeTessBrowserTools(service)) {
      yield* registry.register(tool);
    }
  }),
);
