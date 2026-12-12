import {
  type TessMemoryEvent,
  type TessMemoryItem,
  type TessMemoryLayer,
  type TessMemoryCorrectRequest,
  type TessMemoryForgetRequest,
  type TessMemoryForgetResponse,
} from "@t3tools/contracts";
import { containsSecretLike, type MemorySubject } from "@t3tools/tess-kernel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { TessKernelService } from "./TessKernelService.ts";

export const TESS_OWNER_MEMORY_SCOPE = "tess/owner";

export type TessSpeakerSignal =
  | { readonly type: "typed_owner" }
  | {
      readonly type: "voice";
      readonly isOwner: boolean;
      readonly source: "host_mic" | "remote_client" | "unknown";
    }
  | { readonly type: "guest"; readonly profileId: string };

export const subjectFromSignal = (signal: TessSpeakerSignal | undefined): MemorySubject => {
  if (
    signal?.type === "typed_owner" ||
    (signal?.type === "voice" && signal.isOwner && signal.source === "host_mic")
  )
    return "owner";
  if (signal?.type === "guest" && /^[^\s:]+$/.test(signal.profileId))
    return `guest:${signal.profileId}`;
  return "unknown";
};

const parseMemorySubject = (subject: string): MemorySubject | null => {
  if (subject === "owner" || subject === "unknown") return subject;
  return /^guest:[^\s:]+$/.test(subject) ? `guest:${subject.slice(6)}` : null;
};

const invalidSubject = () =>
  Effect.fail(
    new TessMemoryError({
      code: "invalid_subject",
      detail: "Memory subjects must be owner, unknown, or guest:<profile-id>.",
    }),
  );

export class TessMemoryError extends Schema.TaggedError<TessMemoryError>()("TessMemoryError", {
  code: Schema.Literals([
    "kernel_unavailable",
    "secret_detected",
    "memory_not_found",
    "invalid_forget_confirmation",
    "invalid_subject",
    "operation_failed",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const memoryFailure = (detail = "Tess memory is unavailable.") =>
  new TessMemoryError({ code: "kernel_unavailable", detail });

const rejectSecrets = (fields: ReadonlyArray<string>) =>
  fields.some(containsSecretLike)
    ? Effect.fail(
        new TessMemoryError({
          code: "secret_detected",
          detail: "That looks like a secret, so Tess will not remember it.",
        }),
      )
    : Effect.void;

export class TessMemoryService extends Context.Service<
  TessMemoryService,
  {
    readonly save: (input: {
      readonly text: string;
      readonly kind?: "semantic" | "episodic";
      readonly layer?: TessMemoryLayer;
      readonly provenance?: string;
      readonly confidence?: number;
      readonly scope?: string;
      readonly subject?: string;
    }) => Effect.Effect<{ readonly id: string }, TessMemoryError>;
    readonly list: (input?: {
      readonly query?: string;
      readonly scope?: string;
      readonly subject?: string;
      readonly limit?: number;
      readonly includeSuperseded?: boolean;
      readonly includeArchived?: boolean;
    }) => Effect.Effect<ReadonlyArray<TessMemoryItem>, TessMemoryError>;
    /** Full local export, including superseded history and archived rows. */
    readonly exportMemories: (input?: {
      readonly subject?: string;
      readonly limit?: number;
    }) => Effect.Effect<ReadonlyArray<TessMemoryItem>, TessMemoryError>;
    readonly edit: (input: {
      readonly id: string;
      readonly text: string;
    }) => Effect.Effect<{ readonly updated: true }, TessMemoryError>;
    readonly correct: (
      input: TessMemoryCorrectRequest,
    ) => Effect.Effect<{ readonly id: string }, TessMemoryError>;
    readonly pin: (input: {
      readonly id: string;
      readonly pinned: boolean;
    }) => Effect.Effect<{ readonly updated: true }, TessMemoryError>;
    readonly forget: (
      input: TessMemoryForgetRequest,
    ) => Effect.Effect<TessMemoryForgetResponse, TessMemoryError>;
    /** Conservative turn capture: explicit memories, owner facts, and stated decisions only. */
    readonly captureTurn: (input: {
      readonly input: string;
      readonly provenance: string;
      readonly speaker?: TessSpeakerSignal;
    }) => Effect.Effect<ReadonlyArray<string>, TessMemoryError>;
    readonly neverSay: Effect.Effect<ReadonlyArray<string>, TessMemoryError>;
    readonly notifyDreamChanged: Effect.Effect<void>;
    readonly events: Stream.Stream<TessMemoryEvent>;
  }
>()("t3/tess/TessMemoryService") {}

export const layer = Layer.effect(
  TessMemoryService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const events = yield* PubSub.unbounded<TessMemoryEvent>();
    const publish = (event: Omit<TessMemoryEvent, "type">) =>
      PubSub.publish(events, { type: "memories_changed", ...event } satisfies TessMemoryEvent).pipe(
        Effect.ignore,
      );
    const run = <A>(operation: Parameters<typeof kernel.run<A>>[0]) =>
      kernel.run(operation).pipe(Effect.mapError(() => memoryFailure()));

    const locate = Effect.fn("TessMemoryService.locate")(function* (id: string) {
      const memory = yield* run((stores) => stores.memory.locate(id));
      if (memory === null) {
        return yield* new TessMemoryError({
          code: "memory_not_found",
          detail: "Tess does not have that memory.",
        });
      }
      return memory;
    });

    const save: TessMemoryService["Service"]["save"] = Effect.fn("TessMemoryService.save")(
      function* (input) {
        const provenance = input.provenance ?? "owner";
        const subject = input.subject === undefined ? undefined : parseMemorySubject(input.subject);
        if (input.subject !== undefined && subject === null) return yield* invalidSubject();
        yield* rejectSecrets([input.text, provenance]);
        const id = yield* run((stores) =>
          stores.memory.remember({
            text: input.text,
            kind: input.kind ?? "semantic",
            scope: input.scope ?? TESS_OWNER_MEMORY_SCOPE,
            provenance,
            ...(subject !== undefined && subject !== null ? { subject } : {}),
            ...(input.layer !== undefined ? { layer: input.layer } : {}),
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          }),
        );
        yield* publish({ reason: "saved", memoryId: id });
        return { id };
      },
    );

    const list: TessMemoryService["Service"]["list"] = Effect.fn("TessMemoryService.list")(
      function* (input) {
        const limit = input?.limit ?? 50;
        const includeSuperseded = input?.includeSuperseded ?? false;
        const includeArchived = input?.includeArchived ?? false;
        const subject =
          input?.subject === undefined ? undefined : parseMemorySubject(input.subject);
        if (input?.subject !== undefined && subject === null) return yield* invalidSubject();
        if (input?.query !== undefined && input.query.trim().length > 0) {
          return yield* run((stores) =>
            input.scope === undefined
              ? stores.memory.recallAll({
                  query: input.query ?? "",
                  limit,
                  includeSuperseded,
                  ...(subject !== undefined && subject !== null ? { subject } : {}),
                })
              : stores.memory.recall({
                  scope: input.scope,
                  query: input.query ?? "",
                  limit,
                  includeSuperseded,
                  ...(subject !== undefined && subject !== null ? { subject } : {}),
                }),
          );
        }
        return yield* run((stores) =>
          input?.scope === undefined
            ? stores.memory.listAll(
                limit,
                includeSuperseded,
                includeArchived,
                subject === null ? undefined : subject,
              )
            : stores.memory.list(
                input.scope,
                limit,
                includeSuperseded,
                includeArchived,
                subject === null ? undefined : subject,
              ),
        );
      },
    );

    const exportMemories: TessMemoryService["Service"]["exportMemories"] = Effect.fn(
      "TessMemoryService.exportMemories",
    )(function* (input) {
      const subject = input?.subject === undefined ? undefined : parseMemorySubject(input.subject);
      if (input?.subject !== undefined && subject === null) return yield* invalidSubject();
      return yield* run((stores) =>
        stores.memory.exportAll({
          ...(subject !== undefined && subject !== null ? { subject } : {}),
          ...(input?.limit !== undefined ? { limit: input.limit } : {}),
        }),
      );
    });

    const edit: TessMemoryService["Service"]["edit"] = Effect.fn("TessMemoryService.edit")(
      function* (input) {
        yield* rejectSecrets([input.text]);
        const memory = yield* locate(input.id);
        yield* run((stores) => stores.memory.edit(memory.scope, input.id, input.text));
        yield* publish({ reason: "edited", memoryId: input.id });
        return { updated: true as const };
      },
    );

    const correct: TessMemoryService["Service"]["correct"] = Effect.fn("TessMemoryService.correct")(
      function* (input) {
        yield* rejectSecrets([input.text, input.provenance]);
        const memory = yield* locate(input.id);
        const id = yield* run((stores) =>
          stores.memory.correct({ ...input, scope: memory.scope }),
        ).pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- The kernel error can include the memory being edited.
              new TessMemoryError({
                code: "operation_failed",
                detail: "The memory changed. Reload it before correcting.",
              }),
          ),
        );
        yield* publish({ reason: "edited", memoryId: id });
        return { id };
      },
    );

    const pin: TessMemoryService["Service"]["pin"] = Effect.fn("TessMemoryService.pin")(
      function* (input) {
        const memory = yield* locate(input.id);
        yield* run((stores) => stores.memory.pin(memory.scope, input.id, input.pinned));
        yield* publish({ reason: "pinned", memoryId: input.id });
        return { updated: true as const };
      },
    );

    const forget: TessMemoryService["Service"]["forget"] = Effect.fn("TessMemoryService.forget")(
      function* (input) {
        const selector =
          input.selector.type === "all"
            ? ({ all: true } as const)
            : input.selector.type === "id"
              ? ({ id: input.selector.id } as const)
              : ({ query: input.selector.query } as const);
        let deletedIds: readonly string[] = [];
        const result = yield* run((stores) =>
          stores.memory.forget(null, selector, input.phase, "owner-http", (deleted) => {
            deletedIds = deleted;
          }),
        ).pipe(
          Effect.mapError((error) =>
            error.code === "kernel_unavailable"
              ? new TessMemoryError({
                  code: "invalid_forget_confirmation",
                  detail: "Preview the matching memories again before confirming.",
                })
              : error,
          ),
        );
        if (result.phase === "confirm") {
          if (deletedIds.length > 0)
            yield* run((stores) => stores.mind.erase({ memoryIds: deletedIds }));
          yield* run((stores) => stores.database.checkpoint());
          yield* publish({ reason: "forgotten", memoryId: null, deleted: result.deleted });
        }
        return result;
      },
    );

    const captureTurn: TessMemoryService["Service"]["captureTurn"] = Effect.fn(
      "TessMemoryService.captureTurn",
    )(function* (input) {
      const subject = subjectFromSignal(input.speaker);
      const candidates: string[] = [];
      const remember = input.input.match(
        /(?:remember(?: that)?|note that)[:\s]+([^.!?\n]{4,240})/i,
      );
      if (remember?.[1]) candidates.push(remember[1]);
      for (const match of input.input.matchAll(
        /\bmy\s+([\p{L}\p{N} _-]{2,80}?)\s+(?:is|are)\s+([^.!?\n]{2,160})/giu,
      )) {
        candidates.push(
          `${subject === "owner" ? "Krish" : "Speaker"}'s ${match[1]?.trim()} is ${match[2]?.trim()}`,
        );
      }
      for (const match of input.input.matchAll(
        /\b(?:we decided|decision)[:\s]+([^.!?\n]{4,240})/gi,
      )) {
        candidates.push(`Decision: ${match[1]?.trim()}`);
      }
      const unique = [
        ...new Set(candidates.map((text) => text.trim()).filter((text) => text.length >= 4)),
      ].slice(0, 3);
      if (unique.length === 0) return [];
      const existing = yield* list({ limit: 100 }).pipe(Effect.orElseSucceed(() => []));
      const existingText = new Set(
        existing
          .filter((memory) => memory.subject === subject)
          .map((memory) => memory.text.trim().toLowerCase()),
      );
      const ids: string[] = [];
      for (const text of unique) {
        if (existingText.has(text.toLowerCase())) continue;
        const saved = yield* save({
          text,
          kind: "semantic",
          provenance: input.provenance,
          confidence: 0.8,
          subject,
        }).pipe(Effect.result);
        if (Result.isSuccess(saved)) ids.push(saved.success.id);
      }
      if (ids.length > 0) yield* publish({ reason: "saved", memoryId: ids[0] ?? null });
      return ids;
    });

    return TessMemoryService.of({
      save,
      list,
      exportMemories,
      edit,
      correct,
      pin,
      forget,
      captureTurn,
      neverSay: run((stores) => stores.personal.listNeverSay().map((rule) => rule.phrase)),
      notifyDreamChanged: publish({ reason: "dreamed", memoryId: null }),
      events: Stream.fromPubSub(events),
    });
  }),
);
