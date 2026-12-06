import {
  ClientServerSettingsPatch,
  isTessFollowsServerSettingKey,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { TessActiveHostProxy } from "./activeHostProxy.ts";
import { TessEntityService } from "./entity/TessEntityService.ts";

const sequence = Schema.Int.check(Schema.isGreaterThan(0));
export const TessSettingsReplay = Schema.Struct({
  sequence,
  patch: ClientServerSettingsPatch.check(
    Schema.makeFilter((patch) => Object.keys(patch).every(isTessFollowsServerSettingKey)),
  ),
});
const Outbox = Schema.Struct({
  nextSequence: sequence,
  pending: Schema.Array(TessSettingsReplay),
});
const encodeOutbox = Schema.encodeEffect(Schema.fromJsonString(Outbox));
const decodeOutbox = Schema.decodeEffect(Schema.fromJsonString(Outbox));

const secretName = "tess-shared-settings-outbox";
const outboxError = (operation: "read-file" | "write-file") =>
  new ServerSettingsError({ operation, settingsPath: secretName });

export class TessSettingsOutbox extends Context.Service<
  TessSettingsOutbox,
  {
    readonly present: (settings: ServerSettings) => Effect.Effect<ServerSettings>;
    readonly enqueue: (patch: ServerSettingsPatch) => Effect.Effect<void, ServerSettingsError>;
    readonly enqueueIfUnowned: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<boolean, ServerSettingsError>;
    readonly flush: Effect.Effect<void, ServerSettingsError>;
  }
>()("t3/tess/TessSettingsOutbox") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const entity = yield* TessEntityService;
  const proxy = yield* TessActiveHostProxy;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const { environmentId: source } = yield* environment.getDescriptor;
  const stored = yield* secrets.get(secretName);
  const initial = Option.isSome(stored)
    ? yield* decodeOutbox(new TextDecoder().decode(stored.value)).pipe(
        Effect.mapError(() => outboxError("read-file")),
      )
    : { nextSequence: 1, pending: [] };
  const state = yield* Ref.make<typeof Outbox.Type>(initial);
  const stateGate = yield* Semaphore.make(1);
  const flushGate = yield* Semaphore.make(1);

  // A settings patch can contain a credential and must live in the normal secret directory.
  const persist = Effect.fn("TessSettingsOutbox.persist")(function* (next: typeof Outbox.Type) {
    const json = yield* encodeOutbox(next).pipe(Effect.mapError(() => outboxError("write-file")));
    yield* secrets.set(secretName, new TextEncoder().encode(json)).pipe(
      Effect.mapError(() => outboxError("write-file")),
      Effect.andThen(Ref.set(state, next)),
      Effect.uninterruptible,
    );
  });

  const enqueue = Effect.fn("TessSettingsOutbox.enqueue")(
    function* (patch: ServerSettingsPatch) {
      const current = yield* Ref.get(state);
      yield* persist({
        nextSequence: current.nextSequence + 1,
        pending: [...current.pending, { sequence: current.nextSequence, patch }],
      });
    },
    (effect) => stateGate.withPermit(effect),
  );

  const readStatus = entity.getStatus.pipe(Effect.mapError(() => outboxError("read-file")));
  const flush = flushGate
    .withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const next = current.pending[0];
        if (next === undefined) return;
        const status = yield* readStatus;
        if (status.activeHostId === null) return;
        if (status.activeHostId === status.localHostId) {
          yield* settings.updateSettings(next.patch, {
            replay: { source, sequence: next.sequence },
          });
          const missingVoter = status.membership?.voters.some(
            (voter) =>
              voter !== status.localHostId &&
              !status.hosts.some((host) => host.hostId === voter && host.reachable),
          );
          if (missingVoter) return;
          const sent = yield* entity
            .publishLocalState({ waitForReplication: true })
            .pipe(Effect.option);
          if (Option.isNone(sent)) return;
        } else {
          const response = yield* proxy
            .postIfInactive("settingsReplay", next, { timeoutMs: 4_000 })
            .pipe(Effect.mapError(() => outboxError("write-file")));
          if (response?.status !== 200) return;
          const local = yield* settings.getSettings;
          if ((local.tessSettingsReplayReceipts?.[source] ?? 0) < next.sequence) return;
        }
        yield* stateGate.withPermit(
          Ref.get(state).pipe(
            Effect.flatMap((latest) => persist({ ...latest, pending: latest.pending.slice(1) })),
          ),
        );
      }),
    )
    .pipe(Effect.withSpan("TessSettingsOutbox.flush"));

  return TessSettingsOutbox.of({
    enqueue,
    enqueueIfUnowned: Effect.fn("TessSettingsOutbox.enqueueIfUnowned")(function* (patch) {
      const current = yield* Ref.get(state);
      const status = yield* readStatus;
      if (status.activeHostId !== null && current.pending.length === 0) return false;
      yield* enqueue(patch);
      return true;
    }),
    present: Effect.fn("TessSettingsOutbox.present")(function* (settings) {
      const { pending } = yield* Ref.get(state);
      return pending.reduce(
        (current, operation) => applyServerSettingsPatch(current, operation.patch),
        settings,
      );
    }),
    flush,
  });
});

export const layer = Layer.effect(
  TessSettingsOutbox,
  make.pipe(
    Effect.tap((outbox) =>
      outbox.flush.pipe(
        Effect.catch((error) =>
          Effect.logDebug("Tess shared settings remain queued.", { operation: error.operation }),
        ),
        Effect.repeat(Schedule.spaced("2 seconds")),
        Effect.forkScoped,
      ),
    ),
  ),
);
