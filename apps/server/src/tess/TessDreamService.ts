import type {
  TessDreamAction,
  TessDreamEvent,
  TessDreamJournal,
  TessDreamSummary,
  TessDreamSettings,
  TessDreamControlState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TessKernelService } from "./TessKernelService.ts";
import { TessMemoryService } from "./TessMemoryService.ts";

export class TessDreamError extends Schema.TaggedError<TessDreamError>()("TessDreamError", {
  code: Schema.Literals(["unavailable", "conflict_or_missing"]),
}) {
  override get message(): string {
    return "Tess could not complete the dream operation.";
  }
}

export class TessDreamService extends Context.Service<
  TessDreamService,
  {
    readonly list: Effect.Effect<ReadonlyArray<TessDreamSummary>, TessDreamError>;
    readonly get: (id: string) => Effect.Effect<TessDreamJournal, TessDreamError>;
    readonly act: (action: TessDreamAction) => Effect.Effect<void, TessDreamError>;
    readonly control: Effect.Effect<TessDreamControlState, TessDreamError>;
    readonly setSettings: (
      settings: TessDreamSettings,
    ) => Effect.Effect<TessDreamControlState, TessDreamError>;
    readonly events: Stream.Stream<TessDreamEvent>;
  }
>()("t3/tess/TessDreamService") {}

export const layer = Layer.effect(
  TessDreamService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const memory = yield* TessMemoryService;
    const events = yield* PubSub.unbounded<TessDreamEvent>();
    const unavailable = () => new TessDreamError({ code: "unavailable" });
    const conflict = () => new TessDreamError({ code: "conflict_or_missing" });
    const list = kernel
      .run((stores) => stores.dreams.listRuns())
      .pipe(Effect.mapError(unavailable));
    const control = kernel
      .run((stores) => stores.dreamControl.get())
      .pipe(Effect.mapError(unavailable));
    const setSettings = Effect.fn("TessDreamService.setSettings")(function* (
      settings: TessDreamSettings,
    ) {
      const state = yield* kernel
        .run((stores) => stores.dreamControl.update(settings))
        .pipe(Effect.mapError(unavailable));
      yield* PubSub.publish(events, { type: "dream_changed" }).pipe(Effect.ignore);
      return state;
    });
    const get = Effect.fn("TessDreamService.get")(function* (id: string) {
      return yield* kernel.run((stores) => stores.dreams.list(id)).pipe(Effect.mapError(conflict));
    });
    const act = Effect.fn("TessDreamService.act")(function* (action: TessDreamAction) {
      yield* kernel
        .run((stores) => {
          if (action.type === "accept") stores.dreams.accept(action.changeId);
          else if (action.type === "reject") stores.dreams.reject(action.changeId);
          else stores.dreams.rollback(action.dreamId);
        })
        .pipe(Effect.mapError(conflict));
      yield* PubSub.publish(events, { type: "dream_changed" }).pipe(Effect.ignore);
    });
    return TessDreamService.of({
      list,
      get,
      act,
      control,
      setSettings,
      events: Stream.merge(
        Stream.fromPubSub(events),
        memory.events.pipe(Stream.map(() => ({ type: "dream_changed" as const }))),
      ),
    });
  }),
);
