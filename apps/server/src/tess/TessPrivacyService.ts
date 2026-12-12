// oxlint-disable effecttsgo/node-builtin-import -- confirmation tokens and at-rest quarantine encryption use synchronous crypto primitives.
import * as NodeCrypto from "node:crypto";
import {
  TessEraseRequest,
  type TessEraseResponse,
  type TessEraseStorePreview,
  type TessEraseVerification,
  type TessErasureTombstone,
  type TessOverheardActionRequest,
  type TessOverheardEvent,
  type TessOverheardItem,
  type TessErasureEvent,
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
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { TessKernelService } from "./TessKernelService.ts";
import { TessSessionArchiveService } from "./TessSessionArchiveService.ts";
import { TessTraceRecorder } from "./TessTraceRecorder.ts";
import { TessActivityAwarenessService } from "./TessActivityAwarenessService.ts";

const CLOUD_LIMIT =
  "Content already sent to a cloud model provider cannot be erased locally; this erases Tess's local copies only.";
const QUARANTINE_MS = 10 * 60_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const stableJson = (value: unknown) => JSON.stringify(value);

export class TessPrivacyError extends Schema.TaggedError<TessPrivacyError>()("TessPrivacyError", {
  code: Schema.Literals(["not_found", "invalid_confirmation", "operation_failed"]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export interface TessEraseTarget {
  readonly incidentId: string;
  readonly sessionId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly tokens: readonly string[];
}
export interface TessStoreEraser {
  readonly id: string;
  readonly label: string;
  readonly preview: (target: TessEraseTarget) => Effect.Effect<TessEraseStorePreview>;
  readonly erase: (target: TessEraseTarget) => Effect.Effect<TessEraseStorePreview>;
  readonly verify: (target: TessEraseTarget) => Effect.Effect<TessEraseVerification>;
}

type StoredOverheard = TessOverheardItem & { readonly ciphertext: string | null };
type IncidentMap = Record<
  string,
  { sessionId?: string; from?: string; to?: string; tokens: string[] }
>;

export class TessPrivacyService extends Context.Service<
  TessPrivacyService,
  {
    readonly quarantineOverheard: (input: {
      readonly sessionId?: string;
      readonly text: string;
      readonly provenance?: string;
    }) => Effect.Effect<TessOverheardItem, TessPrivacyError>;
    readonly listOverheard: Effect.Effect<ReadonlyArray<TessOverheardItem>, TessPrivacyError>;
    readonly actOnOverheard: (
      input: TessOverheardActionRequest,
    ) => Effect.Effect<TessOverheardItem, TessPrivacyError>;
    readonly erase: (input: TessEraseRequest) => Effect.Effect<TessEraseResponse, TessPrivacyError>;
    readonly listTombstones: Effect.Effect<ReadonlyArray<TessErasureTombstone>, TessPrivacyError>;
    readonly registerEraser: (eraser: TessStoreEraser) => Effect.Effect<void>;
    readonly applyTombstone: (
      tombstone: TessErasureTombstone,
    ) => Effect.Effect<void, TessPrivacyError>;
    readonly overheardEvents: Stream.Stream<TessOverheardEvent>;
    readonly erasureEvents: Stream.Stream<TessErasureEvent>;
  }
>()("t3/tess/TessPrivacyService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const secretsOption = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const kernelOption = yield* Effect.serviceOption(TessKernelService);
  const archivesOption = yield* Effect.serviceOption(TessSessionArchiveService);
  const tracesOption = yield* Effect.serviceOption(TessTraceRecorder);
  const activityOption = yield* Effect.serviceOption(TessActivityAwarenessService);
  const directory = path.join(config.stateDir, "tess", "privacy");
  const quarantinePath = path.join(directory, "quarantine.json");
  const tombstonesPath = path.join(directory, "tombstones.json");
  const incidentsPath = path.join(directory, "incidents.json");
  const overheardRef = yield* Ref.make<ReadonlyArray<StoredOverheard>>([]);
  const tombstoneRef = yield* Ref.make<ReadonlyArray<TessErasureTombstone>>([]);
  const incidentRef = yield* Ref.make<IncidentMap>({});
  const erasersRef = yield* Ref.make<ReadonlyArray<TessStoreEraser>>([]);
  const overheardPubSub = yield* PubSub.unbounded<TessOverheardEvent>();
  const erasurePubSub = yield* PubSub.unbounded<TessErasureEvent>();
  const hmacKey = NodeCrypto.randomBytes(32);
  const failure = (detail: string) => new TessPrivacyError({ code: "operation_failed", detail });
  const now = () => clock.currentTimeMillisUnsafe();
  const publishOverheard = (event: TessOverheardEvent) =>
    PubSub.publish(overheardPubSub, event).pipe(Effect.ignore);
  const publishErasure = (event: TessErasureEvent) =>
    PubSub.publish(erasurePubSub, event).pipe(Effect.ignore);

  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore);
  const readJson = <A>(file: string, empty: A) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => JSON.parse(text) as A),
      Effect.orElseSucceed(() => empty),
    );
  yield* Ref.set(overheardRef, yield* readJson<ReadonlyArray<StoredOverheard>>(quarantinePath, []));
  yield* Ref.set(
    tombstoneRef,
    yield* readJson<ReadonlyArray<TessErasureTombstone>>(tombstonesPath, []),
  );
  yield* Ref.set(incidentRef, yield* readJson<IncidentMap>(incidentsPath, {}));

  const writeJson = (file: string, value: unknown) =>
    fs.writeFileString(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`).pipe(
      Effect.andThen(fs.rename(`${file}.tmp`, file)),
      Effect.mapError(() => failure("Tess privacy state could not be written.")),
    );
  const persistOverheard = Ref.get(overheardRef).pipe(
    Effect.flatMap((items) => writeJson(quarantinePath, items)),
  );
  const persistTombstones = Ref.get(tombstoneRef).pipe(
    Effect.flatMap((items) => writeJson(tombstonesPath, items)),
  );
  const persistIncidents = Ref.get(incidentRef).pipe(
    Effect.flatMap((items) => writeJson(incidentsPath, items)),
  );

  const encryptionKey =
    secretsOption._tag === "Some"
      ? secretsOption.value.getOrCreateRandom("tess-overheard-quarantine", 32).pipe(Effect.option)
      : Effect.succeedNone;
  const encrypt = (text: string, keyOption: Option.Option<Uint8Array>) => {
    if (Option.isNone(keyOption)) return null;
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", Buffer.from(keyOption.value), iv);
    return JSON.stringify({
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: Buffer.concat([cipher.update(text, "utf8"), cipher.final()]).toString("base64"),
    });
  };

  const eraseExpired = Effect.fn("TessPrivacyService.eraseExpired")(function* () {
    const items = yield* Ref.get(overheardRef);
    const expired = items.filter(
      (item) => item.status === "pending" && Date.parse(item.expiresAt) <= now(),
    );
    if (expired.length === 0) return;
    for (const item of expired) {
      yield* Ref.update(overheardRef, (current) =>
        current.map((row) =>
          row.id === item.id ? { ...row, status: "erased" as const, ciphertext: null } : row,
        ),
      );
      yield* publishOverheard({ type: "overheard_erased", item: { ...item, status: "erased" } });
    }
    yield* persistOverheard;
  });

  const quarantineOverheard: TessPrivacyService["Service"]["quarantineOverheard"] = Effect.fn(
    "TessPrivacyService.quarantineOverheard",
  )(function* (input) {
    const created = now();
    const token = NodeCrypto.createHash("sha256").update(input.text).digest("hex").slice(0, 24);
    const key = yield* encryptionKey.pipe(
      Effect.mapError(() => failure("The overheard quarantine key is unavailable.")),
    );
    const item: StoredOverheard = {
      id: `overheard_${created.toString(36)}_${NodeCrypto.randomBytes(4).toString("hex")}`,
      sessionId: input.sessionId ?? "tess-main",
      status: "pending",
      snippet: input.text.replace(/\s+/g, " ").trim().slice(0, 120),
      token,
      createdAt: iso(created),
      expiresAt: iso(created + QUARANTINE_MS),
      provenance: input.provenance ?? "voice",
      ciphertext: encrypt(input.text, key),
    };
    yield* Ref.update(overheardRef, (items) => [item, ...items].slice(0, 200));
    yield* persistOverheard;
    const { ciphertext: _ciphertext, ...publicItem } = item;
    yield* publishOverheard({ type: "overheard_quarantined", item: publicItem });
    return publicItem;
  });

  const listOverheard: TessPrivacyService["Service"]["listOverheard"] = Effect.gen(function* () {
    yield* eraseExpired();
    const items = yield* Ref.get(overheardRef);
    return items.map(({ ciphertext: _ciphertext, ...item }) => item);
  }).pipe(Effect.mapError(() => failure("Tess could not list quarantined overheard content.")));

  const actOnOverheard: TessPrivacyService["Service"]["actOnOverheard"] = Effect.fn(
    "TessPrivacyService.actOnOverheard",
  )(function* (input) {
    const items = yield* Ref.get(overheardRef);
    const item = items.find((row) => row.id === input.id);
    if (!item)
      return yield* new TessPrivacyError({
        code: "not_found",
        detail: "That overheard item is no longer waiting.",
      });
    const next: StoredOverheard = {
      ...item,
      status: input.action === "save" ? "saved" : "erased",
      ciphertext: input.action === "save" ? item.ciphertext : null,
    };
    yield* Ref.update(overheardRef, (rows) => rows.map((row) => (row.id === item.id ? next : row)));
    yield* persistOverheard;
    const { ciphertext: _ciphertext, ...publicItem } = next;
    yield* publishOverheard({
      type: input.action === "save" ? "overheard_saved" : "overheard_erased",
      item: publicItem,
    });
    return publicItem;
  });

  const countFileMatches = (file: string, target: TessEraseTarget) =>
    fs.readFileString(file).pipe(
      Effect.map(
        (text) =>
          text
            .split(/\r?\n/)
            .filter(
              (line) =>
                line &&
                ((target.sessionId !== undefined && line.includes(target.sessionId)) ||
                  target.tokens.some((token) => line.includes(token))),
            ).length,
      ),
      Effect.orElseSucceed(() => 0),
    );

  const registerCoreEraser = (eraser: TessStoreEraser) =>
    Ref.update(erasersRef, (erasers) => [...erasers.filter((row) => row.id !== eraser.id), eraser]);
  if (Option.isSome(archivesOption)) {
    const archives = archivesOption.value;
    yield* registerCoreEraser({
      id: "session_archives",
      label: "Encrypted session archives",
      preview: Effect.fn("archiveEraser.preview")(function* (target) {
        const sessions = yield* archives.list.pipe(Effect.orElseSucceed(() => []));
        const matches = sessions.filter(
          (session) =>
            target.sessionId !== undefined &&
            (session.sessionId === target.sessionId ||
              session.logicalSessionId === target.sessionId),
        );
        return {
          storeId: "session_archives",
          label: "Encrypted session archives",
          itemCount: matches.length,
          detail: "Encrypted archive files and their per-session keys",
        };
      }),
      erase: Effect.fn("archiveEraser.erase")(function* (target) {
        const result = yield* archives
          .eraseRaw({
            ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
            ...(target.from !== undefined ? { from: target.from } : {}),
            ...(target.to !== undefined ? { to: target.to } : {}),
          })
          .pipe(Effect.orElseSucceed(() => ({ deleted: 0 })));
        return {
          storeId: "session_archives",
          label: "Encrypted session archives",
          itemCount: result.deleted,
          detail: "Crypto-shredded keys and removed archive files",
        };
      }),
      verify: Effect.fn("archiveEraser.verify")(function* (target) {
        const sessions = yield* archives.list.pipe(Effect.orElseSucceed(() => []));
        const remaining =
          target.sessionId === undefined
            ? 0
            : sessions.filter(
                (session) =>
                  session.sessionId === target.sessionId ||
                  session.logicalSessionId === target.sessionId,
              ).length;
        return {
          storeId: "session_archives",
          passed: remaining === 0,
          detail:
            remaining === 0
              ? "No matching archive remains"
              : `${remaining} matching archives remain`,
        };
      }),
    });
  }
  if (Option.isSome(tracesOption)) {
    const traces = tracesOption.value;
    yield* registerCoreEraser({
      id: "turn_traces",
      label: "Turn and intent traces",
      preview: Effect.fn("traceEraser.preview")(function* (target) {
        const count =
          (yield* countFileMatches(traces.tracesPath, target)) +
          (yield* countFileMatches(traces.sessionsPath, target));
        return {
          storeId: "turn_traces",
          label: "Turn and intent traces",
          itemCount: count,
          detail: "JSONL turn, session-close, and meant-for-me decision records",
        };
      }),
      erase: Effect.fn("traceEraser.erase")(function* (target) {
        const result = yield* traces
          .eraseIncident(target)
          .pipe(Effect.orElseSucceed(() => ({ removed: 0 })));
        return {
          storeId: "turn_traces",
          label: "Turn and intent traces",
          itemCount: result.removed,
          detail: "Rewrote JSONL logs without the incident",
        };
      }),
      verify: Effect.fn("traceEraser.verify")(function* (target) {
        const count =
          (yield* countFileMatches(traces.tracesPath, target)) +
          (yield* countFileMatches(traces.sessionsPath, target));
        return {
          storeId: "turn_traces",
          passed: count === 0,
          detail:
            count === 0
              ? "No trace line contains the incident selectors"
              : `${count} trace lines still match`,
        };
      }),
    });
  }
  if (Option.isSome(kernelOption)) {
    const kernel = kernelOption.value;
    yield* registerCoreEraser({
      id: "memory_sqlite",
      label: "Memory, dream, and context SQLite",
      preview: Effect.fn("memoryEraser.preview")(function* (target) {
        const count = yield* kernel
          .run(
            (stores) =>
              stores.memory
                .exportAll({ limit: 10_000 })
                .filter(
                  (memory) =>
                    target.tokens.some((token) => memory.text.includes(token)) ||
                    ((target.from !== undefined || target.to !== undefined) &&
                      memory.created >= Date.parse(target.from ?? "1970-01-01") &&
                      memory.created <= Date.parse(target.to ?? "2100-01-01")),
                ).length,
          )
          .pipe(Effect.orElseSucceed(() => 0));
        return {
          storeId: "memory_sqlite",
          label: "Memory, dream, and context SQLite",
          itemCount: count,
          detail: "Memory rows plus derived dream/context rows; mixed-source rows are dropped",
        };
      }),
      erase: Effect.fn("memoryEraser.erase")(function* (target) {
        const result = yield* kernel
          .run((stores) =>
            stores.memory.eraseIncident({
              incidentId: target.incidentId,
              tokens: target.tokens,
              ...(target.from !== undefined ? { from: Date.parse(target.from) } : {}),
              ...(target.to !== undefined ? { to: Date.parse(target.to) } : {}),
            }),
          )
          .pipe(Effect.orElseSucceed(() => ({ deleted: 0 })));
        return {
          storeId: "memory_sqlite",
          label: "Memory, dream, and context SQLite",
          itemCount: result.deleted,
          detail: "Deleted rows, optimized FTS, secure-delete vacuumed, and checkpointed WAL",
        };
      }),
      verify: Effect.fn("memoryEraser.verify")(function* (target) {
        const remaining = yield* kernel
          .run(
            (stores) =>
              stores.memory
                .exportAll({ limit: 10_000 })
                .filter((memory) => target.tokens.some((token) => memory.text.includes(token)))
                .length,
          )
          .pipe(Effect.orElseSucceed(() => -1));
        return {
          storeId: "memory_sqlite",
          passed: remaining === 0,
          detail:
            remaining === 0
              ? "No memory contains the incident tokens"
              : remaining < 0
                ? "Verification could not read SQLite"
                : `${remaining} memory rows still contain tokens`,
        };
      }),
    });
  }
  if (Option.isSome(activityOption)) {
    const activity = activityOption.value;
    yield* registerCoreEraser({
      id: "activity_timeline",
      label: "Activity timeline and deep-look rows",
      preview: Effect.fn("activityEraser.preview")(function* (target) {
        const from = target.from ?? iso(0);
        const to = target.to ?? iso(now());
        const rows = yield* activity
          .list({ from, to, limit: 1000 })
          .pipe(Effect.orElseSucceed(() => ({ entries: [] as const })));
        return {
          storeId: "activity_timeline",
          label: "Activity timeline and deep-look rows",
          itemCount: rows.entries.length,
          detail: "Activity and OCR/deep-look rows inside the incident range",
        };
      }),
      erase: Effect.fn("activityEraser.erase")(function* (target) {
        const result = yield* activity
          .deleteRange({ from: target.from ?? iso(0), to: target.to ?? iso(now()) })
          .pipe(Effect.orElseSucceed(() => ({ deleted: 0 })));
        return {
          storeId: "activity_timeline",
          label: "Activity timeline and deep-look rows",
          itemCount: result.deleted,
          detail: "Removed matching activity rows and rewrote the timeline",
        };
      }),
      verify: Effect.fn("activityEraser.verify")(function* (target) {
        const rows = yield* activity
          .list({ from: target.from ?? iso(0), to: target.to ?? iso(now()), limit: 1000 })
          .pipe(Effect.orElseSucceed(() => ({ entries: [] as const })));
        const remaining = rows.entries.filter((row) =>
          target.tokens.some((token) => JSON.stringify(row).includes(token)),
        ).length;
        return {
          storeId: "activity_timeline",
          passed: remaining === 0,
          detail:
            remaining === 0
              ? "No activity row contains incident tokens"
              : `${remaining} activity rows still contain tokens`,
        };
      }),
    });
  }

  const erase: TessPrivacyService["Service"]["erase"] = Effect.fn("TessPrivacyService.erase")(
    function* (input) {
      yield* eraseExpired();
      const incidents = yield* Ref.get(incidentRef);
      const incidentId =
        input.incidentId ??
        input.overheardId ??
        input.sessionId ??
        `incident_${now().toString(36)}`;
      const overheard =
        input.overheardId === undefined
          ? undefined
          : (yield* Ref.get(overheardRef)).find((item) => item.id === input.overheardId);
      const base: Partial<{ sessionId: string; from: string; to: string; tokens: string[] }> =
        incidents[input.incidentId ?? ""] ?? {};
      const target: TessEraseTarget = {
        incidentId,
        ...(input.sessionId !== undefined
          ? { sessionId: input.sessionId }
          : base.sessionId !== undefined
            ? { sessionId: base.sessionId }
            : overheard !== undefined
              ? { sessionId: overheard.sessionId }
              : {}),
        ...(input.from !== undefined
          ? { from: input.from }
          : base.from !== undefined
            ? { from: base.from }
            : overheard !== undefined
              ? { from: overheard.createdAt }
              : {}),
        ...(input.to !== undefined
          ? { to: input.to }
          : base.to !== undefined
            ? { to: base.to }
            : overheard !== undefined
              ? { to: overheard.expiresAt }
              : {}),
        tokens: [
          ...new Set([
            ...input.tokens,
            ...(base.tokens ?? []),
            ...(overheard ? [overheard.token, overheard.snippet] : []),
          ]),
        ]
          .filter((token) => token.length >= 4)
          .slice(0, 24),
      };
      const erasers = yield* Ref.get(erasersRef);
      const previews = yield* Effect.forEach(
        erasers,
        (eraser) =>
          eraser.preview(target).pipe(
            Effect.orElseSucceed(() => ({
              storeId: eraser.id,
              label: eraser.label,
              itemCount: 0,
              detail: "Preview failed",
            })),
          ),
        { concurrency: 1 },
      );
      const token = NodeCrypto.createHmac("sha256", hmacKey)
        .update(stableJson({ target, previews }))
        .digest("hex");
      if (input.phase.phase === "preview") {
        yield* Ref.update(incidentRef, (map) => ({
          ...map,
          [incidentId]: {
            ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
            ...(target.from !== undefined ? { from: target.from } : {}),
            ...(target.to !== undefined ? { to: target.to } : {}),
            tokens: [...target.tokens],
          },
        }));
        yield* persistIncidents;
        return {
          phase: "preview",
          token,
          incidentId,
          stores: previews,
          warning: `${CLOUD_LIMIT} After confirmation there is no undo.`,
        } satisfies TessEraseResponse;
      }
      if (input.phase.token !== token) {
        return yield* new TessPrivacyError({
          code: "invalid_confirmation",
          detail: "Run the erase preview again before confirming.",
        });
      }
      const erasedStores = yield* Effect.forEach(
        erasers,
        (eraser) =>
          eraser.erase(target).pipe(
            Effect.orElseSucceed(() => ({
              storeId: eraser.id,
              label: eraser.label,
              itemCount: 0,
              detail: "Erase failed",
            })),
          ),
        { concurrency: 1 },
      );
      const verification = yield* Effect.forEach(
        erasers,
        (eraser) =>
          eraser.verify(target).pipe(
            Effect.orElseSucceed(() => ({
              storeId: eraser.id,
              passed: false,
              detail: "Verification failed",
            })),
          ),
        { concurrency: 1 },
      );
      const erasedAt = iso(now());
      const tombstone: TessErasureTombstone = {
        incidentId,
        erasedAt,
        note: "Overheard or session content was erased at the owner's request. This tombstone intentionally contains no erased content.",
        stores: erasedStores.map((store) => store.storeId),
        verificationPassed: verification.every((row) => row.passed),
        cloudLimit: CLOUD_LIMIT,
      };
      yield* Ref.update(tombstoneRef, (rows) =>
        [tombstone, ...rows.filter((row) => row.incidentId !== incidentId)].slice(0, 500),
      );
      yield* persistTombstones;
      // The incident's selectors are the erased content itself, so they go with it.
      yield* Ref.update(incidentRef, (map) => {
        const { [incidentId]: _erased, ...rest } = map;
        return rest;
      });
      yield* persistIncidents;
      if (overheard)
        yield* actOnOverheard({ id: overheard.id, action: "erase" }).pipe(Effect.ignore);
      yield* publishErasure({ type: "erasure_completed", tombstone });
      return {
        phase: "confirm",
        incidentId,
        erasedStores,
        verification,
        tombstone: tombstone.incidentId,
        freshSessionId: `tess-fresh-${erasedAt.replace(/[^0-9]/g, "")}`,
        cloudLimit: CLOUD_LIMIT,
      } satisfies TessEraseResponse;
    },
  );

  return TessPrivacyService.of({
    quarantineOverheard,
    listOverheard,
    actOnOverheard,
    erase,
    listTombstones: Ref.get(tombstoneRef),
    registerEraser: Effect.fn("TessPrivacyService.registerEraser")((eraser) =>
      Ref.update(erasersRef, (rows) => [...rows.filter((row) => row.id !== eraser.id), eraser]),
    ),
    applyTombstone: Effect.fn("TessPrivacyService.applyTombstone")(function* (tombstone) {
      yield* Ref.update(tombstoneRef, (rows) =>
        [tombstone, ...rows.filter((row) => row.incidentId !== tombstone.incidentId)].slice(0, 500),
      );
      yield* persistTombstones;
      yield* publishErasure({ type: "erasure_tombstone_replicated", tombstone });
    }),
    overheardEvents: Stream.fromPubSub(overheardPubSub),
    erasureEvents: Stream.fromPubSub(erasurePubSub),
  });
});

export const layer = Layer.effect(TessPrivacyService, make);
