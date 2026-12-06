import {
  createMindStores,
  HttpVoiceEraseTransport,
  createOwnerCapability,
  DreamJournal,
  DreamControl,
  GenomeStore,
  MemoryStore,
  PersonalMemoryStore,
  ProfileStore,
  TessDatabase,
  type MindStores,
} from "@t3tools/tess-kernel";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ServerConfig } from "../config.ts";
import { TessVoiceSidecar, loopbackVoiceUrl } from "../speech/TessVoiceSidecar.ts";

interface Stores {
  /** Raw database access is for server-internal migrations; domain services use the stores. */
  readonly database: TessDatabase;
  readonly memory: MemoryStore;
  readonly dreams: DreamJournal;
  readonly dreamControl: DreamControl;
  readonly personal: PersonalMemoryStore;
  readonly genome: GenomeStore;
  readonly profile: ProfileStore;
  readonly mind: MindStores;
}
export class TessOperationError extends Schema.TaggedError<
  TessOperationError,
  { readonly brand: unique symbol }
>()("TessOperationError", {}) {}
export class TessKernelService extends Context.Service<
  TessKernelService,
  {
    readonly enabled: boolean;
    readonly retentionOk: (instance: string, model: string) => boolean;
    readonly run: <A>(operation: (stores: Stores) => A) => Effect.Effect<A, TessOperationError>;
  }
>()("t3/tess/TessKernelService") {}

export const layer = Layer.effect(
  TessKernelService,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const scope = yield* Effect.scope;
    const sidecar = yield* Effect.serviceOption(TessVoiceSidecar);
    const configuredEraseUrl = loopbackVoiceUrl(
      Option.getOrUndefined(
        yield* Config.option(Config.String("T3_TESS_VOICE_ERASE_URL")).pipe(Effect.orDie),
      ),
    );
    const voiceErase: import("@t3tools/tess-kernel").VoiceEraseTransport = {
      erase: (call) => {
        const announced = Option.isSome(sidecar) ? sidecar.value.getEraseUrl() : null;
        const url = announced ?? configuredEraseUrl;
        if (url) new HttpVoiceEraseTransport(url).erase(call);
      },
    };
    // Owner-configured exact [instance, model] pairs. Missing or malformed denies all.
    const pairs = yield* Config.schema(
      Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
      "T3_TESS_RETENTION_OK",
    ).pipe(Effect.orElseSucceed(() => [] as const));
    const allowed = new Set(pairs.map((pair) => JSON.stringify(pair)));
    const stores = yield* Effect.cached(
      Effect.acquireRelease(
        Effect.try({
          try: () => new TessDatabase(stateDir),
          catch: () => new TessOperationError(),
        }),
        (db) => Effect.sync(() => db.close()),
      ).pipe(
        Effect.map((db): Stores => {
          const personal = new PersonalMemoryStore(db);
          return {
            database: db,
            memory: new MemoryStore(db),
            dreams: new DreamJournal(db),
            dreamControl: new DreamControl(db),
            personal,
            genome: new GenomeStore(db, createOwnerCapability()),
            profile: new ProfileStore(db),
            mind: createMindStores(db, personal, { voiceErase }),
          };
        }),
        Effect.provideService(Scope.Scope, scope),
      ),
    );
    return TessKernelService.of({
      enabled: allowed.size > 0,
      retentionOk: (instance, model) => allowed.has(JSON.stringify([instance, model])),
      run: Effect.fn("TessKernelService.run")(<A>(operation: (stores: Stores) => A) =>
        stores.pipe(
          Effect.flatMap((s) =>
            Effect.try({ try: () => operation(s), catch: () => new TessOperationError() }),
          ),
        ),
      ),
    });
  }),
);
