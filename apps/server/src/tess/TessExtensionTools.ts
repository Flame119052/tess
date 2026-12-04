import type { BrowserExtensionAction, BrowserExtensionError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BrowserExtensionService } from "../browserExtension/BrowserExtensionService.ts";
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
  ...(required.length ? { required } : {}),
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

const stringArray = (args: Readonly<Record<string, unknown>>, key: string) => {
  const value = args[key];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of site names.`);
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
};

const run = <A, E>(effect: Effect.Effect<A, E>, say: string) =>
  effect.pipe(
    Effect.map((data) => ({ output: JSON.stringify({ ok: true, say, data }) })),
    Effect.catch((error) =>
      Effect.succeed({
        output: JSON.stringify({
          ok: false,
          say: error instanceof Error ? error.message : "I couldn't use your browser.",
        }),
        isError: true,
      }),
    ),
  );

const activeSessionId = (
  service: BrowserExtensionService["Service"],
  explicit?: string,
): Effect.Effect<string, BrowserExtensionError | TessToolRegistry.TessToolExecutionError> =>
  service.status.pipe(
    Effect.flatMap((status) => {
      if (explicit !== undefined) return Effect.succeed(explicit);
      const session = status.sessions.find(
        (item) =>
          item.state === "active" ||
          item.state === "handoff" ||
          item.state === "stopping" ||
          item.state === "failed",
      );
      return session === undefined
        ? Effect.fail(
            new TessToolRegistry.TessToolExecutionError({
              toolName: "user_browser",
              detail: "No user-browser session is active. Open a page first.",
            }),
          )
        : Effect.succeed(session.sessionId);
    }),
  );

const act = (
  service: BrowserExtensionService["Service"],
  args: Readonly<Record<string, unknown>>,
  action: (sessionId: string) => BrowserExtensionAction,
  say: string,
) =>
  run(
    activeSessionId(service, optionalText(args, "sessionId")).pipe(
      Effect.flatMap((sessionId) => service.act({ sessionId, action: action(sessionId) })),
    ),
    say,
  );

export const makeTessExtensionTools = (
  service: BrowserExtensionService["Service"],
): ReadonlyArray<TessToolRegistry.TessToolDefinition> =>
  TessToolRegistry.withToolDevice({ operation: "browser_use", userSurface: true }, [
    {
      name: "user_browser_pair_start",
      description:
        "Start pairing Tess with the user's real browser extension. Returns a short code and local relay port for the user to enter in the extension.",
      parameters: schema({ label: { type: "string" } }),
      riskLevel: "reversible",
      execute: (args) =>
        run(
          service.pairStart(
            optionalText(args, "label") === undefined
              ? {}
              : { label: optionalText(args, "label")! },
          ),
          "Pairing is ready. Enter this code in the Tess browser extension.",
        ),
    },
    {
      name: "user_browser_status",
      description:
        "Inspect paired real browsers and active Tess-driven browser sessions without reading page contents.",
      parameters: schema({}),
      riskLevel: "read",
      execute: () => run(service.status, "I checked the paired browser state."),
    },
    {
      name: "user_browser_open",
      description:
        "Open a page in the user's paired real browser in the background, using their existing login session. allowedOrigins scopes every later navigation; use this only when the user asks for their real browser or a logged-in site. To use an existing tab, the user must first share it once from the extension popup and status will expose its shareId.",
      parameters: schema(
        {
          url: { type: "string" },
          allowedOrigins: {
            type: "array",
            items: { type: "string" },
            description: "Exact hosts or wildcard hosts such as github.com or *.github.com.",
          },
          browserId: { type: "string" },
          shareId: { type: "string" },
        },
        ["url", "allowedOrigins"],
      ),
      riskLevel: "reversible",
      execute: (args) =>
        run(
          service.open({
            url: text(args, "url"),
            allowedOrigins: stringArray(args, "allowedOrigins"),
            ...(optionalText(args, "browserId")
              ? { browserId: optionalText(args, "browserId")! }
              : {}),
            ...(optionalText(args, "shareId") ? { shareId: optionalText(args, "shareId")! } : {}),
          }),
          "The page is open in your browser.",
        ),
    },
    {
      name: "user_browser_read",
      description:
        "Read the active page in the user's paired browser as a compact accessibility tree with stable refs.",
      parameters: schema({ sessionId: { type: "string" }, tabId: { type: "number" } }),
      riskLevel: "read",
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "read",
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "I read the page in your browser.",
        ),
    },
    {
      name: "user_browser_click",
      description:
        "Click an element ref in the user's paired real browser. This may submit forms, navigate, buy, post, or change account data, so it requires confirmation.",
      parameters: schema(
        {
          sessionId: { type: "string" },
          tabId: { type: "number" },
          ref: { type: "string" },
        },
        ["ref"],
      ),
      riskLevel: "destructive",
      confirmationAssurance: "voiceFaceTouchId",
      describeConfirmation: (args) =>
        `Click ${String(args.ref ?? "that control")} in your real browser? This can submit or change something.`,
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "click",
            ref: text(args, "ref"),
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "I clicked it in your browser.",
        ),
    },
    {
      name: "user_browser_type",
      description:
        "Type into an editable element ref in the user's paired real browser. submit true presses Enter and may submit a form, so it requires confirmation.",
      parameters: schema(
        {
          sessionId: { type: "string" },
          tabId: { type: "number" },
          ref: { type: "string" },
          text: { type: "string" },
          submit: { type: "boolean" },
        },
        ["ref", "text"],
      ),
      riskLevel: "destructive",
      confirmationAssurance: "voiceFaceTouchId",
      describeConfirmation: (args) =>
        args.submit === true
          ? `Type into ${String(args.ref ?? "the field")} in your real browser and submit it?`
          : `Type into ${String(args.ref ?? "the field")} in your real browser?`,
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "type",
            ref: text(args, "ref"),
            text: text(args, "text"),
            submit: args.submit === true,
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "I typed it in your browser.",
        ),
    },
    {
      name: "user_browser_scroll",
      description: "Scroll a page in the user's paired real browser.",
      parameters: schema({
        sessionId: { type: "string" },
        tabId: { type: "number" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
      }),
      riskLevel: "reversible",
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "scroll",
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
            ...(typeof args.deltaX === "number" ? { deltaX: args.deltaX } : {}),
            ...(typeof args.deltaY === "number" ? { deltaY: args.deltaY } : {}),
          }),
          "I scrolled the page.",
        ),
    },
    {
      name: "user_browser_screenshot",
      description: "Capture a screenshot of the controlled page in the user's paired real browser.",
      parameters: schema({ sessionId: { type: "string" }, tabId: { type: "number" } }),
      riskLevel: "read",
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "screenshot",
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "I captured the page.",
        ),
    },
    {
      name: "user_browser_handoff",
      description:
        "Hand the controlled browser page to the user for login, two-factor authentication, payment, or another sensitive step. Tess waits until user_browser_continue.",
      parameters: schema(
        { sessionId: { type: "string" }, tabId: { type: "number" }, reason: { type: "string" } },
        ["reason"],
      ),
      riskLevel: "reversible",
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "handoff",
            reason: text(args, "reason"),
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "The page is yours for that step.",
        ),
    },
    {
      name: "user_browser_continue",
      description: "Resume Tess control after the user finishes a browser handoff step.",
      parameters: schema({ sessionId: { type: "string" }, tabId: { type: "number" } }),
      riskLevel: "reversible",
      execute: (args) =>
        act(
          service,
          args,
          () => ({
            kind: "continue",
            ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
          }),
          "I can continue in your browser.",
        ),
    },
    {
      name: "user_browser_stop",
      description:
        "Stop Tess's control of the user's paired browser session and close only tabs Tess owns. Shared user tabs are left open.",
      parameters: schema({ sessionId: { type: "string" }, reason: { type: "string" } }),
      riskLevel: "reversible",
      execute: (args) =>
        run(
          activeSessionId(service, optionalText(args, "sessionId")).pipe(
            Effect.flatMap((sessionId) =>
              service.stop({
                sessionId,
                ...(optionalText(args, "reason") ? { reason: optionalText(args, "reason")! } : {}),
              }),
            ),
          ),
          "I stopped driving your browser.",
        ),
    },
    {
      name: "user_browser_unpair",
      description:
        "Revoke a paired browser's token and disconnect it. Pairing again is required before Tess can use that browser.",
      parameters: schema({ browserId: { type: "string" } }, ["browserId"]),
      riskLevel: "reversible",
      execute: (args) =>
        run(service.unpair({ browserId: text(args, "browserId") }), "I unpaired that browser."),
    },
  ]);

export const layerTessExtensionToolRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* TessToolRegistry.TessToolRegistry;
    const service = yield* BrowserExtensionService;
    for (const tool of makeTessExtensionTools(service)) yield* registry.register(tool);
  }),
);
