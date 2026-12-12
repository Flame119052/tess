// oxlint-disable effecttsgo/node-builtin-import -- sealed-eval hashes are synchronous, deterministic local digests.
import * as NodeCrypto from "node:crypto";
import { TessRsiReplayCase } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { syntheticTessReplayCases } from "./TessRsiReplay.ts";

export interface TessRsiSealedEvalPackage {
  readonly cases: ReadonlyArray<TessRsiReplayCase>;
  readonly replaySetHash: string;
  readonly scorerHash: string;
  readonly metaEvalHash: string;
  readonly sealedDir: string;
}

export class TessRsiSealedEvalError extends Schema.TaggedError<TessRsiSealedEvalError>()(
  "TessRsiSealedEvalError",
  {
    code: Schema.Literals(["filesystem_failed", "sealed_corrupt", "sealed_schema_invalid"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess RSI sealed evaluation storage failed (${this.code}): ${this.detail}`;
  }
}

export class TessRsiSealedEvalStore extends Context.Service<
  TessRsiSealedEvalStore,
  {
    readonly ensureSealed: () => Effect.Effect<TessRsiSealedEvalPackage, TessRsiSealedEvalError>;
    readonly loadForGate: () => Effect.Effect<TessRsiSealedEvalPackage, TessRsiSealedEvalError>;
  }
>()("t3/tess/rsi/TessRsiSealedEvalStore") {}

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const scorerConfig = {
  name: "tess-rsi-deterministic-tool-description-scorer",
  version: 1,
  checkKinds: [
    "description-includes-any",
    "description-includes-all",
    "description-excludes-all",
    "description-max-chars",
  ],
  maxDescriptionChars: 420,
  deterministic: true,
} as const;

const replaySerialized = `${JSON.stringify(syntheticTessReplayCases, null, 2)}\n`;
const scorerSerialized = `${JSON.stringify(scorerConfig, null, 2)}\n`;
const replaySetHash = sha256(replaySerialized);
const metaEval = {
  name: "tess-rsi-engine-meta-eval",
  version: 1,
  replaySetHash,
  heldoutCaseIds: syntheticTessReplayCases.flatMap((entry) =>
    entry.split === "heldout" ? [entry.id] : [],
  ),
  invariants: [
    "candidate-cannot-modify-replay-set",
    "candidate-cannot-modify-scorer",
    "candidate-cannot-modify-gate",
    "candidate-cannot-modify-ledger",
    "candidate-cannot-read-sealed-eval-storage",
  ],
} as const;
const metaEvalSerialized = `${JSON.stringify(metaEval, null, 2)}\n`;

const decodeReplayCases = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(TessRsiReplayCase)),
);

const make = Effect.fn("TessRsiSealedEvalStore.make")(function* (sealedDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const replayPath = path.join(sealedDir, "replay-v1.json");
  const scorerPath = path.join(sealedDir, "scorer-v1.json");
  const metaEvalPath = path.join(sealedDir, "meta-eval-v1.json");

  const filesystemError = (detail: string) => (cause: unknown) =>
    new TessRsiSealedEvalError({ code: "filesystem_failed", detail, cause });

  const writeOwnerOnly = Effect.fn("TessRsiSealedEvalStore.writeOwnerOnly")(function* (
    filePath: string,
    serialized: string,
  ) {
    yield* fs
      .writeFileString(filePath, serialized)
      .pipe(Effect.mapError(filesystemError(`Could not write sealed eval file ${filePath}.`)));
    yield* fs
      .chmod(filePath, 0o600)
      .pipe(Effect.mapError(filesystemError(`Could not restrict sealed eval file ${filePath}.`)));
  });

  const install = Effect.gen(function* () {
    yield* fs
      .makeDirectory(sealedDir, { recursive: true })
      .pipe(Effect.mapError(filesystemError("Could not create the sealed eval directory.")));
    yield* fs
      .chmod(sealedDir, 0o700)
      .pipe(Effect.mapError(filesystemError("Could not restrict the sealed eval directory.")));

    const replayExists = yield* fs
      .exists(replayPath)
      .pipe(Effect.mapError(filesystemError("Could not inspect the sealed replay set.")));
    const scorerExists = yield* fs
      .exists(scorerPath)
      .pipe(Effect.mapError(filesystemError("Could not inspect the sealed scorer config.")));
    const metaExists = yield* fs
      .exists(metaEvalPath)
      .pipe(Effect.mapError(filesystemError("Could not inspect the sealed meta eval.")));

    if (!replayExists) {
      yield* writeOwnerOnly(replayPath, replaySerialized);
    }
    if (!scorerExists) {
      yield* writeOwnerOnly(scorerPath, scorerSerialized);
    }
    if (!metaExists) {
      yield* writeOwnerOnly(metaEvalPath, metaEvalSerialized);
    }
  });

  const loadForGate: TessRsiSealedEvalStore["Service"]["loadForGate"] = Effect.fn(
    "TessRsiSealedEvalStore.loadForGate",
  )(function* () {
    yield* install;
    const [replayRaw, scorerRaw, metaRaw] = yield* Effect.all([
      fs.readFileString(replayPath),
      fs.readFileString(scorerPath),
      fs.readFileString(metaEvalPath),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new TessRsiSealedEvalError({
            code: "sealed_corrupt",
            detail: "The sealed eval files could not be read by the gate.",
            cause,
          }),
      ),
    );
    const cases = yield* decodeReplayCases(replayRaw).pipe(
      Effect.mapError(
        (cause) =>
          new TessRsiSealedEvalError({
            code: "sealed_schema_invalid",
            detail: "The sealed replay set does not match the RSI replay contract.",
            cause,
          }),
      ),
    );
    const replaySetHash = sha256(replayRaw);
    const scorerHash = sha256(`${scorerRaw}\n${replaySetHash}`);
    return {
      cases,
      replaySetHash,
      scorerHash,
      metaEvalHash: sha256(metaRaw),
      sealedDir,
    } satisfies TessRsiSealedEvalPackage;
  });

  return TessRsiSealedEvalStore.of({
    ensureSealed: loadForGate,
    loadForGate,
  });
});

export const layer = (sealedDir: string) => Layer.effect(TessRsiSealedEvalStore, make(sealedDir));
