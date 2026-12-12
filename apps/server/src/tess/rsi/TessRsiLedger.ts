// oxlint-disable effecttsgo/node-builtin-import -- ledger hashes are synchronous, deterministic local digests.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export interface TessRsiLedgerEntry {
  readonly sequence: number;
  readonly at: string;
  readonly type: string;
  readonly actor: "system" | "gate" | "reviewer" | "submitter" | "owner";
  readonly payload: unknown;
  readonly previousHash: string;
  readonly hash: string;
}

export class TessRsiLedgerError extends Schema.TaggedError<TessRsiLedgerError>()(
  "TessRsiLedgerError",
  {
    code: Schema.Literals(["read_failed", "write_failed", "corrupt"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess RSI ledger failed (${this.code}): ${this.detail}`;
  }
}

export class TessRsiLedger extends Context.Service<
  TessRsiLedger,
  {
    readonly append: (input: {
      readonly type: string;
      readonly actor: TessRsiLedgerEntry["actor"];
      readonly payload: unknown;
    }) => Effect.Effect<TessRsiLedgerEntry, TessRsiLedgerError>;
    readonly entries: () => Effect.Effect<ReadonlyArray<TessRsiLedgerEntry>, TessRsiLedgerError>;
    readonly verify: () => Effect.Effect<
      { readonly valid: boolean; readonly reason: string | null },
      TessRsiLedgerError
    >;
  }
>()("t3/tess/rsi/TessRsiLedger") {}

const GENESIS_HASH = "0".repeat(64);
const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const hashBase = (base: Omit<TessRsiLedgerEntry, "hash">) => sha256(encodeUnknownJson(base));

const parseEntry = (line: string): TessRsiLedgerEntry | null => {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return null;
    const entry = value as TessRsiLedgerEntry;
    return typeof entry.sequence === "number" &&
      typeof entry.at === "string" &&
      typeof entry.type === "string" &&
      typeof entry.actor === "string" &&
      typeof entry.previousHash === "string" &&
      typeof entry.hash === "string"
      ? entry
      : null;
  } catch {
    return null;
  }
};

const make = Effect.fn("TessRsiLedger.make")(function* (ledgerPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const readEntries = Effect.fn("TessRsiLedger.readEntries")(function* () {
    const exists = yield* fs.exists(ledgerPath).pipe(
      Effect.mapError(
        (cause) =>
          new TessRsiLedgerError({
            code: "read_failed",
            detail: "Could not inspect the ledger.",
            cause,
          }),
      ),
    );
    if (!exists) return [] as ReadonlyArray<TessRsiLedgerEntry>;
    const raw = yield* fs.readFileString(ledgerPath).pipe(
      Effect.mapError(
        (cause) =>
          new TessRsiLedgerError({
            code: "read_failed",
            detail: "Could not read the ledger.",
            cause,
          }),
      ),
    );
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        const entry = parseEntry(line);
        return entry === null ? [] : [entry];
      });
  });

  const append: TessRsiLedger["Service"]["append"] = Effect.fn("TessRsiLedger.append")(
    function* (input) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readEntries();
          const previous = existing.at(-1);
          const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
          const base: Omit<TessRsiLedgerEntry, "hash"> = {
            sequence: (previous?.sequence ?? 0) + 1,
            at,
            type: input.type,
            actor: input.actor,
            payload: input.payload,
            previousHash: previous?.hash ?? GENESIS_HASH,
          };
          const entry = { ...base, hash: hashBase(base) } satisfies TessRsiLedgerEntry;
          yield* fs.makeDirectory(path.dirname(ledgerPath), { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new TessRsiLedgerError({
                  code: "write_failed",
                  detail: "Could not create the ledger directory.",
                  cause,
                }),
            ),
          );
          yield* fs
            .writeFileString(ledgerPath, `${encodeUnknownJson(entry)}\n`, { flag: "a" })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new TessRsiLedgerError({
                    code: "write_failed",
                    detail: "Could not append to the ledger.",
                    cause,
                  }),
              ),
            );
          return entry;
        }),
      );
    },
  );

  const verify: TessRsiLedger["Service"]["verify"] = Effect.fn("TessRsiLedger.verify")(
    function* () {
      const entries = yield* readEntries();
      let previousHash = GENESIS_HASH;
      for (const [index, entry] of entries.entries()) {
        if (entry.sequence !== index + 1) {
          return { valid: false, reason: `sequence gap at ${index + 1}` };
        }
        if (entry.previousHash !== previousHash) {
          return { valid: false, reason: `previous hash mismatch at sequence ${entry.sequence}` };
        }
        const base: Omit<TessRsiLedgerEntry, "hash"> = {
          sequence: entry.sequence,
          at: entry.at,
          type: entry.type,
          actor: entry.actor,
          payload: entry.payload,
          previousHash: entry.previousHash,
        };
        if (hashBase(base) !== entry.hash) {
          return { valid: false, reason: `payload hash mismatch at sequence ${entry.sequence}` };
        }
        previousHash = entry.hash;
      }
      return { valid: true, reason: null };
    },
  );

  return TessRsiLedger.of({ append, entries: readEntries, verify });
});

export const layer = (ledgerPath: string) => Layer.effect(TessRsiLedger, make(ledgerPath));
