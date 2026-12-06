import { EnvironmentId, type TessEntityStatus } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TessActiveHostProxy, TessActiveHostUnavailableError } from "./activeHostProxy.ts";
import { TessEntityService } from "./entity/TessEntityService.ts";
import * as TessSettingsOutbox from "./TessSettingsOutbox.ts";

const source = EnvironmentId.make("standby");
const writer = EnvironmentId.make("writer");
const initialStatus: TessEntityStatus = {
  localHostId: source,
  localRole: "standby",
  activeHostId: null,
  lease: null,
  pin: { hostId: null, reason: null, revision: 0, updatedAt: "2025-01-01T00:00:00.000Z" },
  hosts: [],
  localStateVersion: 0,
  migration: null,
  follow: { activeHostId: null, urls: [], generation: null },
};

it.effect(
  "keeps a standby save over restart and safely repeats delivery after a lost acknowledgement",
  () =>
    Effect.gen(function* () {
      const replicaCtx = yield* Layer.build(
        ServerSettings.layerTest({ ttsRate: 1, tessEnvironmentOverrides: { ttsRate: 0.85 } }),
      );
      const replica = Context.get(replicaCtx, ServerSettings.ServerSettingsService);
      const ownerCtx = yield* Layer.build(ServerSettings.layerTest({ ttsRate: 1 }));
      const owner = Context.get(ownerCtx, ServerSettings.ServerSettingsService);
      const file = yield* Ref.make<Option.Option<Uint8Array>>(Option.none());
      const status = yield* Ref.make(initialStatus);
      const lostAck = yield* Ref.make(true);
      const decode = Schema.decodeUnknownEffect(TessSettingsOutbox.TessSettingsReplay);
      const outboxLayer = TessSettingsOutbox.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(TessEntityService)({ getStatus: Ref.get(status) }),
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Ref.get(file),
              set: (_, value) => Ref.set(file, Option.some(Uint8Array.from(value))),
            }),
            Layer.succeed(ServerSettings.ServerSettingsService, replica),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId: source,
                label: "Standby",
                platform: { arch: "arm64", os: "darwin" },
                serverVersion: "test",
                capabilities: { repositoryIdentity: false },
              }),
            }),
            Layer.mock(TessActiveHostProxy)({
              events: Stream.empty,
              postIfInactive: (_operation, payload) =>
                Effect.gen(function* () {
                  const { patch, sequence } = yield* decode(payload).pipe(Effect.orDie);
                  yield* owner
                    .updateSettings(patch, { replay: { source, sequence } })
                    .pipe(Effect.orDie);
                  if (yield* Ref.getAndSet(lostAck, false)) {
                    return yield* new TessActiveHostUnavailableError({
                      message: "The owner persisted the setting, but its reply was lost.",
                    });
                  }
                  return { status: 200, body: {} };
                }),
            }),
          ),
        ),
      );
      const useOutbox = <A, E>(
        use: (outbox: TessSettingsOutbox.TessSettingsOutbox["Service"]) => Effect.Effect<A, E>,
      ) =>
        Effect.scoped(
          Layer.build(outboxLayer).pipe(
            Effect.flatMap((context) =>
              use(Context.get(context, TessSettingsOutbox.TessSettingsOutbox)),
            ),
          ),
        );

      yield* useOutbox((outbox) =>
        Effect.gen(function* () {
          assert.isTrue(yield* outbox.enqueueIfUnowned({ ttsRate: 1.4 }));
          assert.equal((yield* replica.getSettings).ttsRate, 1);
        }),
      );

      yield* useOutbox((outbox) =>
        Effect.gen(function* () {
          assert.equal((yield* outbox.present(yield* replica.getSettings)).ttsRate, 1.4);
          yield* Ref.set(status, { ...initialStatus, activeHostId: writer });
          yield* outbox.flush.pipe(Effect.flip);
          assert.equal((yield* owner.getSettings).ttsRate, 1.4);

          const latest = yield* owner.updateSettings({ ttsRate: 1.25 });
          yield* outbox.flush;
          assert.equal((yield* owner.getSettings).ttsRate, 1.25);

          yield* replica.updateSettings(
            { ttsRate: latest.ttsRate },
            { restoreReplayReceipts: latest.tessSettingsReplayReceipts ?? {} },
          );
          yield* outbox.flush;
          const converged = yield* outbox.present(yield* replica.getSettings);
          assert.equal(converged.ttsRate, 1.25);
          assert.deepEqual(converged.tessEnvironmentOverrides, { ttsRate: 0.85 });
        }),
      );
    }).pipe(Effect.scoped),
);
