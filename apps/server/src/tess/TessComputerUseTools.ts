import type { ComputerUseMode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ComputerUseService } from "../computerUse/ComputerUseService.ts";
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

const mode = (args: Readonly<Record<string, unknown>>): ComputerUseMode | undefined => {
  const value = args.mode;
  return value === "privateBrowser" ||
    value === "pairedBrowser" ||
    value === "backgroundWorkspace" ||
    value === "delegatedAgent" ||
    value === "realScreen"
    ? value
    : undefined;
};

const origins = (args: Readonly<Record<string, unknown>>) =>
  Array.isArray(args.allowedOrigins)
    ? args.allowedOrigins.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : undefined;

const run = <A, E>(effect: Effect.Effect<A, E>, say: string | ((data: A) => string)) =>
  effect.pipe(
    Effect.map((data) => ({
      output: JSON.stringify({ ok: true, say: typeof say === "function" ? say(data) : say, data }),
    })),
    Effect.catch((error) =>
      Effect.succeed({
        output: JSON.stringify({
          ok: false,
          say: error instanceof Error ? error.message : "I couldn't control the computer.",
        }),
        isError: true,
      }),
    ),
  );

export const makeTessComputerUseTools = (
  service: ComputerUseService["Service"],
): ReadonlyArray<TessToolRegistry.TessToolDefinition> =>
  TessToolRegistry.withToolDevice({ operation: "computer_use", userSurface: false }, [
    {
      name: "computer_status",
      description:
        "Show every computer-control surface Tess is using: private Chromium, the paired real browser, hidden background workspace, or the real screen.",
      parameters: schema({}),
      riskLevel: "read",
      execute: () => run(service.status({}), "I checked computer control."),
    },
    {
      name: "computer_route",
      description:
        "Choose and start the right computer-control surface for a task: Tess private Chromium for ordinary web work, the paired real browser for signed-in tabs, a hidden background workspace for apps, or the real screen only when explicitly needed.",
      parameters: schema(
        {
          task: { type: "string" },
          mode: {
            type: "string",
            enum: [
              "privateBrowser",
              "pairedBrowser",
              "backgroundWorkspace",
              "delegatedAgent",
              "realScreen",
            ],
          },
          url: { type: "string" },
          allowedOrigins: { type: "array", items: { type: "string" } },
        },
        ["task"],
      ),
      riskLevel: "destructive",
      describeConfirmation: () =>
        "Start computer control for this task? Tess chooses the safest surface, but the task may require your real screen or signed-in browser.",
      execute: (args) =>
        run(
          service.route({
            task: text(args, "task"),
            ...(mode(args) === undefined ? {} : { preferredMode: mode(args)! }),
            ...(optionalText(args, "url") === undefined ? {} : { url: optionalText(args, "url")! }),
            ...(origins(args) === undefined ? {} : { allowedOrigins: origins(args)! }),
          }),
          "I chose the computer-control surface.",
        ),
    },
    {
      name: "computer_answer_delegation",
      description:
        "Answer an open project or machine clarification for delegated background work. Use this when Tess asked which repository or machine the user meant.",
      parameters: schema({ answer: { type: "string" } }, ["answer"]),
      riskLevel: "reversible",
      execute: (args) =>
        run(
          service.answerDelegation({ answer: text(args, "answer") }),
          "I applied that answer to the delegated work.",
        ),
    },
    {
      name: "computer_stop_all",
      description:
        "Emergency kill switch: immediately stop every form of Tess computer control, including private Chromium, paired-browser sessions, hidden background workspaces, and real-screen control.",
      parameters: schema({ reason: { type: "string" } }),
      riskLevel: "reversible",
      execute: (args) =>
        run(
          service.stopAll({ reason: optionalText(args, "reason") ?? "voice kill switch" }),
          (result) =>
            result.errors.length === 0
              ? "I stopped all computer control."
              : `I stopped ${result.stopped.length} computer-control target${result.stopped.length === 1 ? "" : "s"}, but ${result.errors.length} target${result.errors.length === 1 ? "" : "s"} did not stop cleanly. Check the error list before relying on this.`,
        ),
    },
  ]);

export const layerTessComputerUseToolRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* TessToolRegistry.TessToolRegistry;
    const service = yield* ComputerUseService;
    for (const tool of makeTessComputerUseTools(service)) yield* registry.register(tool);
  }),
);
