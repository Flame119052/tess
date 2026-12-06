import type {
  TessPersonalMemoryAction,
  TessPersonalMemoryEvent,
  TessPersonalMemoryState,
} from "@t3tools/contracts";
import type { MemorySubject } from "@t3tools/tess-kernel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TessKernelService } from "./TessKernelService.ts";
import { TessMemoryService } from "./TessMemoryService.ts";

export class TessPersonalMemoryError extends Schema.TaggedError<TessPersonalMemoryError>()(
  "TessPersonalMemoryError",
  {
    code: Schema.Literals(["invalid_subject", "operation_failed"]),
  },
) {
  override get message(): string {
    return "Tess could not update personal memory.";
  }
}

const subjectOf = (subject: string): MemorySubject | null => {
  if (subject === "owner" || subject === "unknown") return subject;
  const match = /^guest:([^\s:]+)$/.exec(subject);
  return match?.[1] ? `guest:${match[1]}` : null;
};

export class TessPersonalMemoryService extends Context.Service<
  TessPersonalMemoryService,
  {
    readonly state: Effect.Effect<TessPersonalMemoryState, TessPersonalMemoryError>;
    readonly act: (
      action: TessPersonalMemoryAction,
    ) => Effect.Effect<void, TessPersonalMemoryError>;
    readonly events: Stream.Stream<TessPersonalMemoryEvent>;
  }
>()("t3/tess/TessPersonalMemoryService") {}

export const layer = Layer.effect(
  TessPersonalMemoryService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const memory = yield* TessMemoryService;
    const events = yield* PubSub.unbounded<TessPersonalMemoryEvent>();
    const failure = () => new TessPersonalMemoryError({ code: "operation_failed" });
    const state = kernel
      .run((stores) => ({
        card: stores.personal.profileCard(600),
        aliases: stores.personal.listAliases(),
        neverSay: stores.personal.listNeverSay(),
      }))
      .pipe(Effect.mapError(failure));
    const act = Effect.fn("TessPersonalMemoryService.act")(function* (
      action: TessPersonalMemoryAction,
    ) {
      if (action.type === "alias_add") {
        const subject = subjectOf(action.subject);
        if (subject === null)
          return yield* new TessPersonalMemoryError({ code: "invalid_subject" });
        yield* kernel
          .run((stores) => stores.personal.addAlias({ ...action, subject }))
          .pipe(Effect.mapError(failure));
      } else if (action.type === "alias_remove") {
        yield* kernel
          .run((stores) => stores.personal.removeAlias(action.id))
          .pipe(Effect.mapError(failure));
      } else if (action.type === "never_say_add") {
        yield* kernel
          .run((stores) => stores.personal.addNeverSay(action))
          .pipe(Effect.mapError(failure));
      } else {
        yield* kernel
          .run((stores) => stores.personal.removeNeverSay(action.id))
          .pipe(Effect.mapError(failure));
      }
      yield* PubSub.publish(events, {
        type: "personal_memory_changed",
      } satisfies TessPersonalMemoryEvent).pipe(Effect.ignore);
    });
    return TessPersonalMemoryService.of({
      state,
      act,
      events: Stream.merge(
        Stream.fromPubSub(events),
        memory.events.pipe(Stream.map(() => ({ type: "personal_memory_changed" as const }))),
      ),
    });
  }),
);
