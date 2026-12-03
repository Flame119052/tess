import {
  TessSessionArchiveRecord,
  type TessSessionArchiveEvent,
  type TessSessionArchiveSummary,
  type TessSessionEndReason,
  type TessTraceMessage,
  type TessTurnTrace,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { containsSecretLike } from "@t3tools/tess-kernel";
import { scrubTessMessage, scrubTessText, scrubTessTrace } from "./TessTracePrivacy.ts";

export class TessSessionArchiveError extends Schema.TaggedError<TessSessionArchiveError>()(
  "TessSessionArchiveError",
  {
    code: Schema.Literals(["not_found", "operation_failed"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(TessSessionArchiveRecord));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(TessSessionArchiveRecord));

const summaryOf = (record: TessSessionArchiveRecord): TessSessionArchiveSummary => ({
  sessionId: record.sessionId,
  logicalSessionId: record.logicalSessionId,
  state: record.state,
  startedAt: record.startedAt,
  updatedAt: record.updatedAt,
  endedAt: record.endedAt,
  endReason: record.endReason,
  summary: record.summary,
  messageCount: record.messages.length,
  traceCount: record.traces.length,
});

const fileName = (sessionId: string) => `${encodeURIComponent(sessionId)}.json`;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export class TessSessionArchiveService extends Context.Service<
  TessSessionArchiveService,
  {
    readonly recordTurn: (input: {
      readonly sessionId: string;
      readonly logicalSessionId: string;
      readonly startedAtMs: number;
      readonly turnMessages: ReadonlyArray<TessTraceMessage>;
      readonly trace: TessTurnTrace;
    }) => Effect.Effect<TessSessionArchiveSummary, TessSessionArchiveError>;
    readonly close: (input: {
      readonly sessionId: string;
      readonly logicalSessionId: string;
      readonly startedAtMs: number;
      readonly endedAtMs: number;
      readonly reason: TessSessionEndReason;
      readonly summary: string | null;
    }) => Effect.Effect<TessSessionArchiveSummary, TessSessionArchiveError>;
    readonly list: Effect.Effect<ReadonlyArray<TessSessionArchiveSummary>, TessSessionArchiveError>;
    readonly read: (
      sessionId: string,
    ) => Effect.Effect<TessSessionArchiveRecord, TessSessionArchiveError>;
    readonly delete: (
      sessionId: string,
    ) => Effect.Effect<{ readonly deleted: true }, TessSessionArchiveError>;
    readonly latestSummary: (
      logicalSessionId?: string,
    ) => Effect.Effect<string | null, TessSessionArchiveError>;
    readonly events: Stream.Stream<TessSessionArchiveEvent>;
  }
>()("t3/tess/TessSessionArchiveService") {}

const makeWithDirectory = Effect.fn("TessSessionArchiveService.makeWithDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const events = yield* PubSub.unbounded<TessSessionArchiveEvent>();
  const archiveWrites = yield* Semaphore.make(1);

  const failure = (detail: string, cause?: unknown) =>
    new TessSessionArchiveError({
      code: "operation_failed",
      detail,
      ...(cause !== undefined ? { cause } : {}),
    });
  const fileFor = (sessionId: string) => path.join(directory, fileName(sessionId));

  const write = Effect.fn("TessSessionArchiveService.write")(function* (
    record: TessSessionArchiveRecord,
  ) {
    if (containsSecretLike(record.sessionId) || containsSecretLike(record.logicalSessionId)) {
      return yield* failure("Tess cannot save an archive with a secret in its identifier.");
    }
    const normalized: TessSessionArchiveRecord = {
      ...record,
      summary: record.summary === null ? null : scrubTessText(record.summary),
      messages: record.messages.map(scrubTessMessage),
      traces: record.traces.map(scrubTessTrace),
      messageCount: record.messages.length,
      traceCount: record.traces.length,
    };
    const encoded = yield* encodeRecord(normalized).pipe(
      Effect.mapError((cause) => failure("Could not encode a Tess session archive.", cause)),
    );
    const file = fileFor(record.sessionId);
    const temporary = `${file}.tmp`;
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(temporary, encoded)),
      Effect.andThen(fs.rename(temporary, file)),
      Effect.mapError((cause) => failure("Could not write a Tess session archive.", cause)),
    );
    const summary = summaryOf(normalized);
    yield* PubSub.publish(events, {
      type: record.state === "ended" ? "session_archived" : "session_saved",
      session: summary,
    } satisfies TessSessionArchiveEvent).pipe(Effect.ignore);
    return summary;
  });

  const read: TessSessionArchiveService["Service"]["read"] = Effect.fn(
    "TessSessionArchiveService.read",
  )(function* (sessionId) {
    const file = fileFor(sessionId);
    const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return yield* new TessSessionArchiveError({
        code: "not_found",
        detail: "Tess does not have that archived session.",
      });
    }
    const contents = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((cause) => failure("Could not read a Tess session archive.", cause)));
    return yield* decodeRecord(contents).pipe(
      Effect.mapError((cause) => failure("Could not decode a Tess session archive.", cause)),
    );
  });

  const readOption = (sessionId: string) =>
    read(sessionId).pipe(
      Effect.asSome,
      Effect.catchTags({
        TessSessionArchiveError: (error) =>
          error.code === "not_found" ? Effect.succeedNone : Effect.fail(error),
      }),
    );

  const recordTurnOne: TessSessionArchiveService["Service"]["recordTurn"] = Effect.fn(
    "TessSessionArchiveService.recordTurnOne",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const existing = yield* readOption(input.sessionId);
    const base: TessSessionArchiveRecord = Option.isSome(existing)
      ? existing.value
      : {
          sessionId: input.sessionId,
          logicalSessionId: input.logicalSessionId,
          state: "active",
          startedAt: iso(input.startedAtMs),
          updatedAt: iso(nowMs),
          endedAt: null,
          endReason: null,
          summary: null,
          messageCount: 0,
          traceCount: 0,
          messages: [],
          traces: [],
        };
    const hasTrace = base.traces.some((trace) => trace.meta.run_id === input.trace.meta.run_id);
    return yield* write({
      ...base,
      state: "active",
      updatedAt: iso(nowMs),
      messages: [...base.messages, ...input.turnMessages],
      traces: hasTrace ? base.traces : [...base.traces, input.trace],
    });
  });

  const recordTurn: TessSessionArchiveService["Service"]["recordTurn"] = Effect.fn(
    "TessSessionArchiveService.recordTurn",
  )((input) => archiveWrites.withPermit(recordTurnOne(input)));

  const closeOne: TessSessionArchiveService["Service"]["close"] = Effect.fn(
    "TessSessionArchiveService.closeOne",
  )(function* (input) {
    const existing = yield* readOption(input.sessionId);
    const base: TessSessionArchiveRecord = Option.isSome(existing)
      ? existing.value
      : {
          sessionId: input.sessionId,
          logicalSessionId: input.logicalSessionId,
          state: "active",
          startedAt: iso(input.startedAtMs),
          updatedAt: iso(input.endedAtMs),
          endedAt: null,
          endReason: null,
          summary: null,
          messageCount: 0,
          traceCount: 0,
          messages: [],
          traces: [],
        };
    return yield* write({
      ...base,
      state: "ended",
      updatedAt: iso(input.endedAtMs),
      endedAt: iso(input.endedAtMs),
      endReason: input.reason,
      summary: input.summary,
    });
  });

  const close: TessSessionArchiveService["Service"]["close"] = Effect.fn(
    "TessSessionArchiveService.close",
  )((input) => archiveWrites.withPermit(closeOne(input)));

  const list: TessSessionArchiveService["Service"]["list"] = Effect.gen(function* () {
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    const sessions: TessSessionArchiveSummary[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const sessionId = decodeURIComponent(entry.slice(0, -".json".length));
      const record = yield* read(sessionId).pipe(Effect.option);
      if (Option.isSome(record)) sessions.push(summaryOf(record.value));
    }
    return sessions.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
  });

  const remove: TessSessionArchiveService["Service"]["delete"] = Effect.fn(
    "TessSessionArchiveService.delete",
  )(function* (sessionId) {
    yield* read(sessionId);
    yield* fs
      .remove(fileFor(sessionId))
      .pipe(Effect.mapError((cause) => failure("Could not delete a Tess session archive.", cause)));
    yield* PubSub.publish(events, {
      type: "session_deleted",
      sessionId,
    } satisfies TessSessionArchiveEvent).pipe(Effect.ignore);
    return { deleted: true as const };
  });

  const latestSummary: TessSessionArchiveService["Service"]["latestSummary"] = Effect.fn(
    "TessSessionArchiveService.latestSummary",
  )(function* (logicalSessionId) {
    const sessions = yield* list;
    return (
      sessions.find(
        (session) =>
          session.state === "ended" &&
          session.summary !== null &&
          (logicalSessionId === undefined || session.logicalSessionId === logicalSessionId),
      )?.summary ?? null
    );
  });

  return TessSessionArchiveService.of({
    recordTurn,
    close,
    list,
    read,
    delete: remove,
    latestSummary,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(
  TessSessionArchiveService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWithDirectory(path.join(config.stateDir, "tess", "session-archives"));
  }),
);

export const layerWithDirectory = (directory: string) =>
  Layer.effect(TessSessionArchiveService, makeWithDirectory(directory));
