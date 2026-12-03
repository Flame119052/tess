import { TessRsiVariant } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export class TessRsiArchiveError extends Schema.TaggedError<TessRsiArchiveError>()(
  "TessRsiArchiveError",
  {
    code: Schema.Literals(["read_failed", "write_failed", "corrupt", "not_found"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess RSI variant archive failed (${this.code}): ${this.detail}`;
  }
}

export class TessRsiArchive extends Context.Service<
  TessRsiArchive,
  {
    readonly appendRevision: (
      variant: typeof TessRsiVariant.Type,
    ) => Effect.Effect<void, TessRsiArchiveError>;
    readonly list: () => Effect.Effect<
      ReadonlyArray<typeof TessRsiVariant.Type>,
      TessRsiArchiveError
    >;
    readonly get: (id: string) => Effect.Effect<typeof TessRsiVariant.Type, TessRsiArchiveError>;
  }
>()("t3/tess/rsi/TessRsiArchive") {}

const encodeVariant = Schema.encodeEffect(Schema.fromJsonString(TessRsiVariant));
const decodeVariant = Schema.decodeEffect(Schema.fromJsonString(TessRsiVariant));

const make = Effect.fn("TessRsiArchive.make")(function* (archivePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const list: TessRsiArchive["Service"]["list"] = Effect.fn("TessRsiArchive.list")(function* () {
    const exists = yield* fs
      .exists(archivePath)
      .pipe(
        Effect.mapError(
          (cause) =>
            new TessRsiArchiveError({
              code: "read_failed",
              detail: "Could not inspect the archive.",
              cause,
            }),
        ),
      );
    if (!exists) return [];
    const raw = yield* fs
      .readFileString(archivePath)
      .pipe(
        Effect.mapError(
          (cause) =>
            new TessRsiArchiveError({
              code: "read_failed",
              detail: "Could not read the archive.",
              cause,
            }),
        ),
      );
    const latest = new Map<string, typeof TessRsiVariant.Type>();
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue;
      const variant = yield* decodeVariant(line).pipe(
        Effect.mapError(
          (cause) =>
            new TessRsiArchiveError({
              code: "corrupt",
              detail: "A variant archive row does not match the contract.",
              cause,
            }),
        ),
      );
      latest.set(variant.id, variant);
    }
    return [...latest.values()].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt),
    );
  });

  const appendRevision: TessRsiArchive["Service"]["appendRevision"] = Effect.fn(
    "TessRsiArchive.appendRevision",
  )(function* (variant) {
    const line = yield* encodeVariant(variant).pipe(
      Effect.mapError(
        (cause) =>
          new TessRsiArchiveError({
            code: "write_failed",
            detail: "A variant could not be encoded for the archive.",
            cause,
          }),
      ),
    );
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(archivePath), { recursive: true });
        yield* fs.writeFileString(archivePath, `${line}\n`, { flag: "a" });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new TessRsiArchiveError({
              code: "write_failed",
              detail: "Could not append the variant archive.",
              cause,
            }),
        ),
      ),
    );
  });

  const get: TessRsiArchive["Service"]["get"] = Effect.fn("TessRsiArchive.get")(function* (id) {
    const variants = yield* list();
    const variant = variants.find((entry) => entry.id === id);
    if (variant === undefined) {
      return yield* new TessRsiArchiveError({
        code: "not_found",
        detail: `Variant ${id} is not in the archive.`,
      });
    }
    return variant;
  });

  return TessRsiArchive.of({ appendRevision, list, get });
});

export const layer = (archivePath: string) => Layer.effect(TessRsiArchive, make(archivePath));
