import { TessSessionCloseTrace, TessTurnTrace } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { scrubTessText, scrubTessTrace } from "./TessTracePrivacy.ts";

export class TessTraceRecorderError extends Schema.TaggedError<TessTraceRecorderError>()(
  "TessTraceRecorderError",
  {
    operation: Schema.Literals(["record", "list"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Tess trace recorder ${this.operation} failed.`;
  }
}

export class TessTraceRecorder extends Context.Service<
  TessTraceRecorder,
  {
    readonly tracesPath: string;
    /** Session closes live beside the turn traces, so a long-lived session is visible as one row. */
    readonly sessionsPath: string;
    readonly record: (trace: TessTurnTrace) => Effect.Effect<void, TessTraceRecorderError>;
    readonly recordSessionClose: (
      trace: TessSessionCloseTrace,
    ) => Effect.Effect<void, TessTraceRecorderError>;
    readonly listRecent: (
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<TessTurnTrace>, TessTraceRecorderError>;
  }
>()("t3/tess/TessTraceRecorder") {}

const DEFAULT_RECENT_LIMIT = 50;
const MAX_RECENT_LIMIT = 500;
const decodeTraceJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(TessTurnTrace));
const encodeTraceJsonLine = Schema.encodeEffect(Schema.fromJsonString(TessTurnTrace));
const encodeSessionCloseJsonLine = Schema.encodeEffect(
  Schema.fromJsonString(TessSessionCloseTrace),
);

const makeWithPath = Effect.fn("TessTraceRecorder.makeWithPath")(function* (tracesPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeLock = yield* Semaphore.make(1);
  const parentDir = path.dirname(tracesPath);
  const sessionsPath = path.join(parentDir, "sessions.jsonl");

  const record: TessTraceRecorder["Service"]["record"] = Effect.fn("TessTraceRecorder.record")(
    function* (trace) {
      const line = yield* encodeTraceJsonLine(scrubTessTrace(trace)).pipe(
        Effect.mapError(
          (cause) =>
            new TessTraceRecorderError({
              operation: "record",
              path: tracesPath,
              cause,
            }),
        ),
      );
      yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          yield* fs.makeDirectory(parentDir, { recursive: true });
          yield* fs.writeFileString(tracesPath, `${line}\n`, { flag: "a" });
        }).pipe(
          Effect.mapError(
            (cause) =>
              new TessTraceRecorderError({
                operation: "record",
                path: tracesPath,
                cause,
              }),
          ),
        ),
      );
    },
  );

  const recordSessionClose: TessTraceRecorder["Service"]["recordSessionClose"] = Effect.fn(
    "TessTraceRecorder.recordSessionClose",
  )(function* (trace) {
    const line = yield* encodeSessionCloseJsonLine({
      ...trace,
      thread_id: scrubTessText(trace.thread_id),
      run_id: scrubTessText(trace.run_id),
      session_id: scrubTessText(trace.session_id),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new TessTraceRecorderError({
            operation: "record",
            path: sessionsPath,
            cause,
          }),
      ),
    );
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(parentDir, { recursive: true });
        yield* fs.writeFileString(sessionsPath, `${line}\n`, { flag: "a" });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new TessTraceRecorderError({
              operation: "record",
              path: sessionsPath,
              cause,
            }),
        ),
      ),
    );
  });

  const listRecent: TessTraceRecorder["Service"]["listRecent"] = Effect.fn(
    "TessTraceRecorder.listRecent",
  )(function* (requestedLimit) {
    const limit = Math.max(
      1,
      Math.min(MAX_RECENT_LIMIT, Math.trunc(requestedLimit ?? DEFAULT_RECENT_LIMIT)),
    );
    const exists = yield* fs.exists(tracesPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [];

    const content = yield* fs.readFileString(tracesPath).pipe(
      Effect.mapError(
        (cause) =>
          new TessTraceRecorderError({
            operation: "list",
            path: tracesPath,
            cause,
          }),
      ),
    );
    const lines = content.split(/\r?\n/);
    const traces: TessTurnTrace[] = [];
    for (let i = lines.length - 1; i >= 0 && traces.length < limit; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const decoded = decodeTraceJsonLine(line);
      if (Option.isSome(decoded)) {
        traces.push(decoded.value);
      }
    }
    return traces;
  });

  return TessTraceRecorder.of({
    tracesPath,
    sessionsPath,
    record,
    recordSessionClose,
    listRecent,
  });
});

export const layer = Layer.effect(
  TessTraceRecorder,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWithPath(path.join(config.stateDir, "tess", "traces.jsonl"));
  }),
);

export const layerWithPath = (tracesPath: string) =>
  Layer.effect(TessTraceRecorder, makeWithPath(tracesPath));
