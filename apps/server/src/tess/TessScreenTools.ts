import type { ScreenControlAction } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ScreenControlService } from "../screen/ScreenControlService.ts";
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
const pid = (args: Readonly<Record<string, unknown>>) => {
  const value = args.pid;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new Error("pid must be a positive integer.");
  return value;
};
const point = (args: Readonly<Record<string, unknown>>, key: string) => {
  const value = args[key];
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${key} must be a number.`);
  return value;
};

const run = <A, E>(effect: Effect.Effect<A, E>, say: string) =>
  effect.pipe(
    Effect.map((data) => ({ output: JSON.stringify({ ok: true, say, data }) })),
    Effect.catch((error) =>
      Effect.succeed({
        output: JSON.stringify({
          ok: false,
          say: error instanceof Error ? error.message : "I couldn't control the screen.",
        }),
        isError: true,
      }),
    ),
  );

const activeSession = (service: ScreenControlService["Service"]) =>
  service.status({}).pipe(
    Effect.filterOrElse(
      (snapshot): snapshot is Exclude<typeof snapshot, null> => snapshot !== null,
      () => service.start({}),
    ),
  );

const act = (
  service: ScreenControlService["Service"],
  action: (sessionId: string) => ScreenControlAction,
  say: string,
) =>
  run(
    activeSession(service).pipe(
      Effect.flatMap((snapshot) =>
        service.act({ sessionId: snapshot.sessionId, action: action(snapshot.sessionId) }),
      ),
    ),
    say,
  );

/** Screen tools that only look; the rest drive input and need computer use on the caller. */
const SCREEN_OBSERVE_TOOLS: ReadonlySet<string> = new Set([
  "screen_status",
  "screen_windows",
  "screen_capture",
]);

const makeTessScreenTools = (
  service: ScreenControlService["Service"],
): ReadonlyArray<TessToolRegistry.TessToolDefinition> =>
  TessToolRegistry.withToolDevice(
    (name) => ({
      operation: SCREEN_OBSERVE_TOOLS.has(name) ? "screen_observe" : "computer_use",
      userSurface: true,
    }),
    [
      {
        name: "screen_status",
        description:
          "Inspect the user's real screen: permission state, visible windows, and whether Tess control is active.",
        parameters: schema({}),
        riskLevel: "read",
        execute: () => run(service.status({}), "I checked the screen."),
      },
      {
        name: "screen_start",
        description:
          "Start explicit control of the user's real screen. Use only when the user asks for screen control rather than hidden automation.",
        parameters: schema({ label: { type: "string" } }),
        riskLevel: "destructive",
        describeConfirmation: () =>
          "Start controlling your real screen? You can stop it at any time.",
        execute: (args) =>
          run(
            service.start(typeof args.label === "string" ? { label: args.label } : {}),
            "Screen control is on.",
          ),
      },
      {
        name: "screen_windows",
        description:
          "List visible windows on the user's real screen with app names, titles, and process IDs.",
        parameters: schema({}),
        riskLevel: "read",
        execute: () => act(service, () => ({ kind: "windows" }), "I listed the windows."),
      },
      {
        name: "screen_capture",
        description: "Capture the real screen or one visible window. Returns a PNG image payload.",
        parameters: schema({ windowId: { type: "number" } }),
        riskLevel: "read",
        execute: (args) =>
          act(
            service,
            () => ({
              kind: "capture",
              ...(typeof args.windowId === "number" ? { windowId: args.windowId } : {}),
            }),
            "I captured the screen.",
          ),
      },
      {
        name: "screen_click",
        description:
          "Click coordinates in an app on the user's real screen. Requires confirmation because it can activate controls.",
        parameters: schema(
          {
            pid: { type: "number" },
            x: { type: "number" },
            y: { type: "number" },
            button: { type: "string", enum: ["left", "middle", "right"] },
          },
          ["pid", "x", "y"],
        ),
        riskLevel: "destructive",
        describeConfirmation: (args) =>
          `Click at (${String(args.x)}, ${String(args.y)}) on your real screen?`,
        execute: (args) =>
          act(
            service,
            () => ({
              kind: "click",
              pid: pid(args),
              x: point(args, "x"),
              y: point(args, "y"),
              ...(typeof args.button === "string"
                ? { button: args.button as "left" | "middle" | "right" }
                : {}),
            }),
            "I clicked the screen.",
          ),
      },
      {
        name: "screen_type",
        description:
          "Type text into an app on the user's real screen. Requires confirmation because text may submit or change data.",
        parameters: schema({ pid: { type: "number" }, text: { type: "string" } }, ["pid", "text"]),
        riskLevel: "destructive",
        describeConfirmation: () => "Type text into the app on your real screen?",
        execute: (args) =>
          act(
            service,
            () => ({ kind: "type", pid: pid(args), text: text(args, "text") }),
            "I typed it.",
          ),
      },
      {
        name: "screen_key",
        description: "Press a key or shortcut in an app on the user's real screen.",
        parameters: schema(
          {
            pid: { type: "number" },
            key: { type: "string" },
            modifiers: { type: "array", items: { type: "string" } },
          },
          ["pid", "key"],
        ),
        riskLevel: "destructive",
        describeConfirmation: (args) =>
          `Press ${String(args.key ?? "the key")} on your real screen?`,
        execute: (args) =>
          act(
            service,
            () => ({
              kind: "key",
              pid: pid(args),
              key: text(args, "key"),
              modifiers: Array.isArray(args.modifiers)
                ? args.modifiers.filter(
                    (m): m is "Shift" | "Control" | "Alt" | "Meta" =>
                      m === "Shift" || m === "Control" || m === "Alt" || m === "Meta",
                  )
                : [],
            }),
            "I pressed the key.",
          ),
      },
      {
        name: "screen_scroll",
        description: "Scroll an app on the user's real screen.",
        parameters: schema(
          { pid: { type: "number" }, deltaX: { type: "number" }, deltaY: { type: "number" } },
          ["pid"],
        ),
        riskLevel: "reversible",
        execute: (args) =>
          act(
            service,
            () => ({
              kind: "scroll",
              pid: pid(args),
              deltaX: typeof args.deltaX === "number" ? args.deltaX : 0,
              deltaY: typeof args.deltaY === "number" ? args.deltaY : 0,
            }),
            "I scrolled.",
          ),
      },
      {
        name: "screen_stop",
        description:
          "Immediately stop Tess's control of the user's real screen. This is the reverse action and kill switch for screen control.",
        parameters: schema({}),
        riskLevel: "reversible",
        execute: () => run(service.stop({ reason: "user stop" }), "Screen control is off."),
      },
    ],
  );

export const layerTessScreenToolRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* TessToolRegistry.TessToolRegistry;
    const service = yield* ScreenControlService;
    for (const tool of makeTessScreenTools(service)) yield* registry.register(tool);
  }),
);
