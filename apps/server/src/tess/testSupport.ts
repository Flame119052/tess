import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TessContextService from "./TessContextService.ts";
import * as TessIntentDecisionService from "./TessIntentDecisionService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";

const tessTestContextService: TessContextService.TessContextService["Service"] = {
  assemble: () => Effect.succeed(TessContextService.emptyContext),
};
const tessTestMemoryService: TessMemoryService.TessMemoryService["Service"] = {
  save: () => Effect.succeed({ id: "memory-test" }),
  list: () => Effect.succeed([]),
  edit: () => Effect.succeed({ updated: true as const }),
  pin: () => Effect.succeed({ updated: true as const }),
  forget: () =>
    Effect.succeed({
      phase: "preview" as const,
      token: "token",
      count: 0,
      matches: [],
    }),
  captureTurn: () => Effect.succeed([]),
  events: Stream.empty,
};
const tessTestProactiveService: TessProactiveService.TessProactiveService["Service"] = {
  list: () => Effect.succeed({ enabled: false, suggestions: [], rateLimitedUntil: null }),
  evaluate: () => Effect.succeed({ enabled: false, rateLimited: false, suggestion: null }),
  dismiss: () =>
    Effect.fail(
      new TessProactiveService.TessProactiveError({
        code: "suggestion_not_found",
        detail: "not found",
      }),
    ),
  restore: () =>
    Effect.fail(
      new TessProactiveService.TessProactiveError({
        code: "suggestion_not_found",
        detail: "not found",
      }),
    ),
  events: Stream.empty,
};
const tessTestIntentDecisionService: TessIntentDecisionService.TessIntentDecisionService["Service"] =
  {
    decide: (input) =>
      Effect.succeed({
        decision: input.wakeWordDetected ? ("act" as const) : ("ask" as const),
        reason: "test decision",
        confidence: 1,
      }),
  };

export const makeTessRuntimeTestSupport = (overrides?: {
  readonly context?: Partial<TessContextService.TessContextService["Service"]>;
  readonly memory?: Partial<TessMemoryService.TessMemoryService["Service"]>;
  readonly proactive?: Partial<TessProactiveService.TessProactiveService["Service"]>;
  readonly intent?: Partial<TessIntentDecisionService.TessIntentDecisionService["Service"]>;
}) =>
  Layer.mergeAll(
    Layer.succeed(TessContextService.TessContextService, {
      ...tessTestContextService,
      ...overrides?.context,
    }),
    Layer.succeed(TessMemoryService.TessMemoryService, {
      ...tessTestMemoryService,
      ...overrides?.memory,
    }),
    Layer.succeed(TessProactiveService.TessProactiveService, {
      ...tessTestProactiveService,
      ...overrides?.proactive,
    }),
    Layer.succeed(TessIntentDecisionService.TessIntentDecisionService, {
      ...tessTestIntentDecisionService,
      ...overrides?.intent,
    }),
  );

export const layerTessRuntimeTestSupport = makeTessRuntimeTestSupport();
