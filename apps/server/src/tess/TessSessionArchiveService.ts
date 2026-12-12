import {
  TessSessionArchiveRecord,
  type TessSessionArchiveEvent,
  type TessSessionArchiveSummary,
  type TessSessionEndReason,
  type TessTraceMessage,
  type TessTurnTrace,
} from "@t3tools/contracts";
// oxlint-disable effecttsgo/node-builtin-import -- archive encryption uses synchronous AES-GCM inside atomic file writes.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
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
  pinnedRaw: record.pinnedRaw ?? false,
  compactedAt: record.compactedAt ?? null,
  rawRetentionExpiresAt: record.rawRetentionExpiresAt ?? null,
  dreamPending: record.dreamPending ?? false,
  dreamAttempts: record.dreamAttempts ?? 0,
  dreamNextRetryAt: record.dreamNextRetryAt ?? null,
  messageCount: record.messages.length,
  traceCount: record.traces.length,
});

const fileName = (sessionId: string) => `${encodeURIComponent(sessionId)}.json`;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const parseStoredJson = (text: string) => JSON.parse(text) as unknown;
const keyName = (sessionId: string) =>
  `tess-session-archive-${NodeCrypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
const ENCRYPTION_VERSION = "aes-256-gcm/v1";
// Long enough for one dream call on a local model, which runs 20-50 s.
const HOOK_TIMEOUT_MS = 120_000;

type StoredArchivePayload =
  | TessSessionArchiveRecord
  | {
      readonly encryption: typeof ENCRYPTION_VERSION;
      readonly iv: string;
      readonly tag: string;
      readonly data: string;
    };

const isEncryptedPayload = (
  value: unknown,
): value is Exclude<StoredArchivePayload, TessSessionArchiveRecord> =>
  typeof value === "object" &&
  value !== null &&
  (value as { encryption?: unknown }).encryption === ENCRYPTION_VERSION;

const emptyRecord = (input: {
  readonly sessionId: string;
  readonly logicalSessionId: string;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
}): TessSessionArchiveRecord => ({
  sessionId: input.sessionId,
  logicalSessionId: input.logicalSessionId,
  state: "active",
  startedAt: iso(input.startedAtMs),
  updatedAt: iso(input.updatedAtMs),
  endedAt: null,
  endReason: null,
  summary: null,
  pinnedRaw: false,
  compactedAt: null,
  rawRetentionExpiresAt: null,
  dreamPending: false,
  dreamAttempts: 0,
  dreamNextRetryAt: null,
  messageCount: 0,
  traceCount: 0,
  messages: [],
  traces: [],
});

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
    readonly setPinned: (input: {
      readonly sessionId: string;
      readonly pinned: boolean;
    }) => Effect.Effect<TessSessionArchiveSummary, TessSessionArchiveError>;
    readonly compactExpired: () => Effect.Effect<
      {
        readonly scanned: number;
        readonly compacted: number;
        readonly skippedPinned: number;
        readonly hookTimedOut: boolean;
      },
      TessSessionArchiveError
    >;
    readonly registerPreCompactHook: (
      hook: (record: TessSessionArchiveRecord) => Effect.Effect<void, TessSessionArchiveError>,
    ) => Effect.Effect<void>;
    readonly eraseRaw: (input: {
      readonly sessionId?: string;
      readonly from?: string;
      readonly to?: string;
    }) => Effect.Effect<{ readonly deleted: number }, TessSessionArchiveError>;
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
  const secretsOption = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const events = yield* PubSub.unbounded<TessSessionArchiveEvent>();
  const archiveWrites = yield* Semaphore.make(1);

  const failure = (detail: string, cause?: unknown) =>
    new TessSessionArchiveError({
      code: "operation_failed",
      detail,
      ...(cause !== undefined ? { cause } : {}),
    });
  const fileFor = (sessionId: string) => path.join(directory, fileName(sessionId));

  const encryptionKey = (sessionId: string) =>
    secretsOption._tag === "Some"
      ? secretsOption.value.getOrCreateRandom(keyName(sessionId), 32).pipe(Effect.option)
      : Effect.succeedNone;

  const encryptRecord = (record: TessSessionArchiveRecord, encoded: string) =>
    encryptionKey(record.sessionId).pipe(
      Effect.map((keyOption) => {
        if (Option.isNone(keyOption)) return encoded;
        const iv = NodeCrypto.randomBytes(12);
        const cipher = NodeCrypto.createCipheriv("aes-256-gcm", Buffer.from(keyOption.value), iv);
        const data = Buffer.concat([cipher.update(encoded, "utf8"), cipher.final()]);
        return JSON.stringify({
          encryption: ENCRYPTION_VERSION,
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
          data: data.toString("base64"),
        });
      }),
    );

  const decryptPayload = Effect.fn("TessSessionArchiveService.decryptPayload")(function* (
    sessionId: string,
    text: string,
  ) {
    const parsed: unknown = parseStoredJson(text);
    if (!isEncryptedPayload(parsed)) return text;
    if (secretsOption._tag === "None") throw new Error("Archive encryption key store unavailable.");
    const key = yield* secretsOption.value.get(keyName(sessionId));
    if (Option.isNone(key)) throw new Error("Archive encryption key was destroyed.");
    const decipher = NodeCrypto.createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key.value),
      Buffer.from(parsed.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  });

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
    const plain = yield* encodeRecord(normalized).pipe(
      Effect.mapError((cause) => failure("Could not encode a Tess session archive.", cause)),
    );
    const encoded = yield* encryptRecord(normalized, plain).pipe(
      Effect.mapError((cause) => failure("Could not encrypt a Tess session archive.", cause)),
    );
    const file = fileFor(record.sessionId);
    const temporary = `${file}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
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
    const stored = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((cause) => failure("Could not read a Tess session archive.", cause)));
    const parsed = yield* Effect.try({
      try: () => parseStoredJson(stored),
      catch: (cause) => failure("Could not decode a Tess session archive.", cause),
    });
    const decrypted = isEncryptedPayload(parsed)
      ? yield* decryptPayload(sessionId, stored).pipe(
          Effect.mapError((cause) => failure("Could not decrypt a Tess session archive.", cause)),
        )
      : stored;
    return yield* decodeRecord(decrypted).pipe(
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
      : emptyRecord({
          sessionId: input.sessionId,
          logicalSessionId: input.logicalSessionId,
          startedAtMs: input.startedAtMs,
          updatedAtMs: nowMs,
        });
    if (input.trace.meta.quarantined === true) {
      return summaryOf(base);
    }
    const hasTrace = base.traces.some((trace) => trace.meta.run_id === input.trace.meta.run_id);
    return yield* write({
      ...base,
      state: "active",
      updatedAt: iso(nowMs),
      rawRetentionExpiresAt:
        base.compactedAt === null
          ? iso(input.startedAtMs + 86_400_000)
          : base.rawRetentionExpiresAt,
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
      : emptyRecord({
          sessionId: input.sessionId,
          logicalSessionId: input.logicalSessionId,
          startedAtMs: input.startedAtMs,
          updatedAtMs: input.endedAtMs,
        });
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

  const setPinned: TessSessionArchiveService["Service"]["setPinned"] = Effect.fn(
    "TessSessionArchiveService.setPinned",
  )(function* (input) {
    const record = yield* read(input.sessionId);
    return yield* write({
      ...record,
      pinnedRaw: input.pinned,
      updatedAt: iso(yield* Clock.currentTimeMillis),
    });
  });

  const preCompactHookRef = yield* Ref.make<
    (record: TessSessionArchiveRecord) => Effect.Effect<void, TessSessionArchiveError>
  >(() => Effect.void);
  const registerPreCompactHook: TessSessionArchiveService["Service"]["registerPreCompactHook"] = (
    hook,
  ) => Ref.set(preCompactHookRef, hook);

  const compactOne = Effect.fn("TessSessionArchiveService.compactOne")(function* (
    record: TessSessionArchiveRecord,
    retentionMs: number,
  ) {
    if ((record.pinnedRaw ?? false) || record.compactedAt !== null || record.state !== "ended") {
      return { compacted: false, hookTimedOut: false };
    }
    const rawExpires =
      Date.parse(record.rawRetentionExpiresAt ?? "") || Date.parse(record.startedAt) + retentionMs;
    if ((yield* Clock.currentTimeMillis) < rawExpires)
      return { compacted: false, hookTimedOut: false };
    const nowMs = yield* Clock.currentTimeMillis;
    const retryAt = Date.parse(record.dreamNextRetryAt ?? "") || 0;
    if ((record.dreamPending ?? false) && retryAt > nowMs) {
      return { compacted: false, hookTimedOut: false };
    }
    const hook = yield* Ref.get(preCompactHookRef);
    const hookExit = yield* hook(record).pipe(Effect.timeout(HOOK_TIMEOUT_MS), Effect.result);
    const hookTimedOut = hookExit._tag === "Failure";
    if (hookTimedOut) {
      const attempts = (record.dreamAttempts ?? 0) + 1;
      const backoffMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts - 1, 10));
      yield* write({
        ...record,
        dreamPending: true,
        dreamAttempts: attempts,
        dreamNextRetryAt: iso(nowMs + backoffMs),
        updatedAt: iso(nowMs),
      });
      return { compacted: false, hookTimedOut: true };
    }
    const summary =
      record.summary ??
      `Tess session from ${record.startedAt}: ${
        (record.traces.some((trace) => trace.meta.quarantined === true) ? [] : record.messages)
          .filter((message) => message.role === "user")
          .slice(-3)
          .map((message) => message.content.replace(/\s+/g, " ").trim())
          .join(" | ")
          .slice(0, 260) || "private conversation summary unavailable"
      }`;
    yield* write({
      ...record,
      summary,
      messages: [],
      traces: [],
      messageCount: 0,
      traceCount: 0,
      compactedAt: iso(yield* Clock.currentTimeMillis),
      dreamPending: false,
      dreamAttempts: record.dreamAttempts ?? 0,
      dreamNextRetryAt: null,
      updatedAt: iso(yield* Clock.currentTimeMillis),
    });
    return { compacted: true, hookTimedOut };
  });

  const compactExpired: TessSessionArchiveService["Service"]["compactExpired"] = Effect.fn(
    "TessSessionArchiveService.compactExpired",
  )(function* () {
    const settings =
      settingsOption._tag === "Some"
        ? yield* settingsOption.value.getSettings.pipe(Effect.option)
        : Option.none();
    const retentionMs =
      settingsOption._tag === "Some" && Option.isSome(settings)
        ? settings.value.tessRuntime.sessionArchiveRetentionMs
        : 86_400_000;
    const sessions = yield* list;
    let compacted = 0;
    let skippedPinned = 0;
    let hookTimedOut = false;
    for (const session of sessions) {
      const recordOption = yield* read(session.sessionId).pipe(Effect.option);
      if (Option.isNone(recordOption)) continue;
      const result = yield* compactOne(recordOption.value, retentionMs);
      if (recordOption.value.pinnedRaw) skippedPinned += 1;
      if (result.compacted) compacted += 1;
      hookTimedOut ||= result.hookTimedOut;
    }
    return { scanned: sessions.length, compacted, skippedPinned, hookTimedOut };
  });

  const eraseRaw: TessSessionArchiveService["Service"]["eraseRaw"] = Effect.fn(
    "TessSessionArchiveService.eraseRaw",
  )(function* (input) {
    const sessions = yield* list;
    const fromMs = input.from === undefined ? null : Date.parse(input.from);
    const toMs = input.to === undefined ? null : Date.parse(input.to);
    let deleted = 0;
    for (const session of sessions) {
      if (
        input.sessionId !== undefined &&
        session.sessionId !== input.sessionId &&
        session.logicalSessionId !== input.sessionId
      )
        continue;
      const started = Date.parse(session.startedAt);
      if ((fromMs !== null && started < fromMs) || (toMs !== null && started > toMs)) continue;
      yield* remove(session.sessionId).pipe(Effect.ignore);
      if (secretsOption._tag === "Some") {
        yield* secretsOption.value.remove(keyName(session.sessionId)).pipe(Effect.ignore);
      }
      deleted += 1;
    }
    return { deleted };
  });

  yield* Effect.forever(
    Effect.sleep("1 minute").pipe(Effect.andThen(compactExpired().pipe(Effect.ignore))),
  ).pipe(Effect.forkScoped);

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
    setPinned,
    compactExpired,
    registerPreCompactHook,
    eraseRaw,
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
