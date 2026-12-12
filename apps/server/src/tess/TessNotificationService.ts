// oxlint-disable effecttsgo/node-builtin-import -- notification ids use random bytes because no cryptographic identity is required.
import * as NodeCrypto from "node:crypto";
import {
  type TessDelegatedNotification,
  type TessDelegatedNotificationKind,
  type TessNotificationEvent,
  type TessNotificationQueueState,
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
import { TessLiveAwarenessService } from "./TessLiveAwarenessService.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const RATE_LIMIT_MS = 60_000;
const MAX_ITEMS = 100;

export class TessNotificationError extends Schema.TaggedError<TessNotificationError>()(
  "TessNotificationError",
  { code: Schema.Literals(["operation_failed"]), detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export class TessNotificationService extends Context.Service<
  TessNotificationService,
  {
    readonly state: Effect.Effect<TessNotificationQueueState, TessNotificationError>;
    readonly enqueue: (input: {
      readonly kind: TessDelegatedNotificationKind;
      readonly summary: string;
      readonly threadId?: string | null;
      readonly taskId?: string | null;
      readonly momentId?: string | null;
      readonly reason?: string | null;
      readonly dedupeKey?: string;
    }) => Effect.Effect<TessNotificationQueueState, TessNotificationError>;
    readonly markRead: Effect.Effect<TessNotificationQueueState, TessNotificationError>;
    /** Delivers one short batch at a safe moment chosen by the runtime. Urgent input requests lead. */
    readonly deliverDue: Effect.Effect<
      ReadonlyArray<TessDelegatedNotification>,
      TessNotificationError
    >;
    readonly clear: Effect.Effect<TessNotificationQueueState, TessNotificationError>;
    readonly setMuted: (
      muted: boolean,
    ) => Effect.Effect<TessNotificationQueueState, TessNotificationError>;
    readonly events: Stream.Stream<TessNotificationEvent>;
  }
>()("t3/tess/TessNotificationService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const liveOption = yield* Effect.serviceOption(TessLiveAwarenessService);
  const file = path.join(config.stateDir, "tess", "notifications.json");
  const stateRef = yield* Ref.make<TessNotificationQueueState>({
    muted: false,
    items: [],
    rateLimitedUntil: null,
  });
  const pubsub = yield* PubSub.unbounded<TessNotificationEvent>();
  const now = () => clock.currentTimeMillisUnsafe();
  const failure = (detail: string) =>
    new TessNotificationError({ code: "operation_failed", detail });
  yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.ignore);
  const persisted = yield* fs.readFileString(file).pipe(
    Effect.map((text) => JSON.parse(text) as TessNotificationQueueState),
    Effect.orElseSucceed(() => null),
  );
  if (persisted) yield* Ref.set(stateRef, persisted);
  const publishState = Effect.gen(function* () {
    const state = yield* Ref.get(stateRef);
    yield* PubSub.publish(pubsub, { type: "notifications_changed", state }).pipe(Effect.ignore);
    return state;
  });
  const persist = Ref.get(stateRef).pipe(
    Effect.flatMap((state) =>
      fs
        .writeFileString(`${file}.tmp`, `${JSON.stringify(state)}\n`)
        .pipe(Effect.andThen(fs.rename(`${file}.tmp`, file))),
    ),
    Effect.mapError(() => failure("Tess could not persist notifications.")),
  );
  const state = publishState.pipe(
    Effect.mapError(() => failure("Tess could not read notifications.")),
  );
  const enqueue: TessNotificationService["Service"]["enqueue"] = Effect.fn(
    "TessNotificationService.enqueue",
  )(function* (input) {
    const created = now();
    const key =
      input.dedupeKey ??
      `${input.kind}:${input.threadId ?? ""}:${input.taskId ?? ""}:${input.summary}`;
    const existing = (yield* Ref.get(stateRef)).items.find(
      (item) => item.dedupeKey === key && item.deliveredAt === null,
    );
    if (!existing) {
      const item: TessDelegatedNotification = {
        id: `notice_${created.toString(36)}_${NodeCrypto.randomBytes(4).toString("hex")}`,
        kind: input.kind,
        dedupeKey: key,
        threadId: input.threadId ?? null,
        taskId: input.taskId ?? null,
        ...(input.momentId !== undefined ? { momentId: input.momentId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        summary: input.summary.replace(/\s+/g, " ").trim().slice(0, 240),
        createdAt: iso(created),
        deliveredAt: null,
      };
      yield* Ref.update(stateRef, (state) => ({
        ...state,
        items: [item, ...state.items].slice(0, MAX_ITEMS),
      }));
      yield* PubSub.publish(pubsub, { type: "notification_queued", item }).pipe(Effect.ignore);
    }
    yield* persist;
    return yield* publishState;
  });

  if (Option.isSome(liveOption)) {
    yield* Stream.runForEach(liveOption.value.events, (event) =>
      event.type === "activity_created" &&
      (event.item.kind === "agent_finished" || event.item.kind === "turn_failed")
        ? enqueue({
            kind: event.item.kind === "turn_failed" ? "failed" : "finished",
            summary: event.item.summary,
            threadId: event.item.threadId,
            dedupeKey: event.item.id,
          }).pipe(Effect.ignore)
        : Effect.void,
    ).pipe(Effect.forkScoped);
  }

  const priority = (kind: TessDelegatedNotificationKind) =>
    kind === "needs_input" ? 0 : kind === "question" ? 1 : kind === "failed" ? 2 : 3;
  const undeliveredSorted = (items: ReadonlyArray<TessDelegatedNotification>) =>
    items
      .filter((item) => item.deliveredAt === null)
      .toSorted(
        (a, b) => priority(a.kind) - priority(b.kind) || a.createdAt.localeCompare(b.createdAt),
      )
      .slice(0, 4);

  const markItemsDelivered = Effect.fn("TessNotificationService.markItemsDelivered")(function* (
    ids: ReadonlySet<string>,
  ) {
    const delivered = iso(now());
    yield* Ref.update(stateRef, (current) => ({
      ...current,
      items: current.items.map((item) =>
        ids.has(item.id) && item.deliveredAt === null ? { ...item, deliveredAt: delivered } : item,
      ),
      rateLimitedUntil: ids.size === 0 ? current.rateLimitedUntil : iso(now() + RATE_LIMIT_MS),
    }));
    yield* persist;
  });

  const deliverDue = Effect.gen(function* () {
    const current = yield* Ref.get(stateRef);
    const limitedUntil =
      current.rateLimitedUntil === null ? 0 : Date.parse(current.rateLimitedUntil);
    if (current.muted || limitedUntil > now())
      return [] as ReadonlyArray<TessDelegatedNotification>;
    const batch = undeliveredSorted(current.items);
    if (batch.length === 0) return batch;
    yield* markItemsDelivered(new Set(batch.map((item) => item.id)));
    yield* PubSub.publish(pubsub, { type: "notification_batch_due", items: batch }).pipe(
      Effect.ignore,
    );
    yield* publishState;
    return batch;
  }).pipe(Effect.mapError(() => failure("Tess could not deliver notifications.")));

  const markRead = Effect.gen(function* () {
    const unread = undeliveredSorted((yield* Ref.get(stateRef)).items);
    yield* markItemsDelivered(new Set(unread.map((item) => item.id)));
    return yield* publishState;
  }).pipe(Effect.mapError(() => failure("Tess could not mark notifications read.")));

  return TessNotificationService.of({
    state,
    enqueue,
    markRead,
    deliverDue,
    clear: Ref.update(stateRef, (state) => ({ ...state, items: [] })).pipe(
      Effect.andThen(persist),
      Effect.andThen(publishState),
      Effect.mapError(() => failure("Tess could not clear notifications.")),
    ),
    setMuted: Effect.fn("TessNotificationService.setMuted")((muted) =>
      Ref.update(stateRef, (state) => ({ ...state, muted })).pipe(
        Effect.andThen(persist),
        Effect.andThen(publishState),
        Effect.mapError(() => failure("Tess could not change notification mute.")),
      ),
    ),
    events: Stream.fromPubSub(pubsub),
  });
});

export const layer = Layer.effect(TessNotificationService, make);
