import {
  settingsSecretLiteral,
  TextGenerationError,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { decodeMistralSettings, MistralSettings } from "../settings.ts";
import { makeMistralAdapterV2Driver, type MistralAdapterV2DriverEnv } from "./adapter.ts";
import {
  makeMistralLearnedModelOptionsStore,
  withMistralLearnedModelOptions,
} from "./learnedModelOptions.ts";
import { mergeMistralLiveCatalog } from "./liveCatalog.ts";
import { readMistralAccount } from "./local.ts";
import { makeMistralUsageLimitsReader } from "./mistralUsageLimits.ts";
import { mistralUsageReader } from "./mistralUsageScan.ts";
import {
  MISTRAL_DRIVER,
  checkMistralProviderStatus,
  initialMistralSnapshot,
  type LiveCatalog,
} from "./status.ts";
import { readVibePlanText } from "./vibePlanUsage.ts";

const unsupported = (operation: string) => () =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Mistral Vibe does not provide application text generation.",
    }),
  );
const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: MISTRAL_DRIVER,
  packageName: null,
});
export type MistralDriverEnv = MistralAdapterV2DriverEnv;
export const MistralDriver: ProviderDriver<MistralSettings, MistralDriverEnv> = {
  driverKind: MISTRAL_DRIVER,
  metadata: { displayName: "Mistral", supportsMultipleInstances: true },
  configSchema: MistralSettings,
  defaultConfig: () => decodeMistralSettings({}),
  usage: mistralUsageReader,
  create: Effect.fn("MistralDriver.create")(function* (input) {
    const { instanceId, displayName, accentColor, enabled } = input;
    const env = yield* mergeProviderInstanceEnvironment(
      input.environment,
      yield* HostProcess.Environment,
    );
    const config = { ...input.config, enabled };
    const source = yield* makeProviderSnapshotSettingsSource(config);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: MISTRAL_DRIVER,
      instanceId,
    });
    const stamp = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      driverKind: MISTRAL_DRIVER,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const clock = yield* Clock.Clock;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    const runPromise = Effect.runPromiseWith(
      yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
    );
    const limits = makeMistralUsageLimitsReader({
      now: () => clock.currentTimeMillisUnsafe(),
      // Vibe's plan is only readable through its own agent, which runs on the signed-in account.
      readVibePlan: () =>
        runPromise(
          readVibePlanText({
            binaryPath: config.binaryPath,
            env,
            platform,
            arch,
          }),
        ),
    });
    const host = yield* ProviderHost.ProviderHost;
    const learnedModelOptions = yield* makeMistralLearnedModelOptionsStore({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      settings: config,
    });
    const checkUsageLimits = Effect.promise(async () =>
      limits.read(await readMistralAccount(env), settingsSecretLiteral(config.apiKey)),
    );
    const managed = yield* makeManagedServerProvider({
      ...source,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      resolveMaintenance: () => Effect.succeed(maintenance),
      initialSnapshot: () => Effect.succeed(stamp(initialMistralSnapshot(config))),
      checkProvider: checkMistralProviderStatus(config, env, limits).pipe(
        Effect.tap((provider) => learnedModelOptions.setVersion(provider.version)),
        Effect.map(stamp),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      checkUsageLimits,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: MISTRAL_DRIVER,
            instanceId,
            detail: "Could not build Mistral snapshot.",
            cause,
          }),
      ),
    );

    // Overlay live ACP state without launching another version or billing probe
    // on every commands update, rate-limit notification or successful prompt.
    const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
    const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
    let live: LiveCatalog = {};
    const render = (base: ServerProvider) =>
      Effect.map(learnedModelOptions.get, (learned): ServerProvider => {
        const usageLimits = limits.current() ?? base.usageLimits;
        const catalog = mergeMistralLiveCatalog({
          baseModels: base.models,
          liveModels: live.models,
        });
        const models = withMistralLearnedModelOptions({
          models: catalog.models,
          fallbackModels: base.models,
          sharedOptions: learned.sharedOptions,
          learned: learned.models,
          liveModelSlugs: catalog.liveModelSlugs,
        });
        const customModelCapabilities =
          learned.sharedOptions.length === 0
            ? null
            : createModelCapabilities({ optionDescriptors: learned.sharedOptions });
        return {
          ...base,
          ...(live.slashCommands !== undefined ? { slashCommands: live.slashCommands } : {}),
          ...(live.skills !== undefined ? { skills: live.skills } : {}),
          models: providerModelsFromSettings(
            models,
            config.customModels,
            customModelCapabilities,
          ).map((m) => ({
            ...m,
            supportsTextGeneration: false,
          })),
          ...(usageLimits ? { usageLimits } : {}),
        };
      });
    const getSnapshot = managed.getSnapshot.pipe(Effect.flatMap(render));
    const scope = yield* Effect.scope;
    let resetTimer: Fiber.Fiber<void> | undefined;
    const orchestrationAdapter = yield* makeMistralAdapterV2Driver({
      onCatalog: (update) =>
        Effect.suspend(() => {
          const next = { ...live, ...update };
          if (Equal.equals(live, next)) return Effect.void;
          live = next;
          return notify;
        }),
      onSessionOptions: Effect.fn("Mistral.onSessionOptions")(function* (update) {
        const before = yield* learnedModelOptions.get;
        yield* learnedModelOptions.learnShared(update.sharedOptions);
        if (update.currentModelId !== null) {
          yield* learnedModelOptions.learn(update.currentModelId, update.modelOptions, "live");
        }
        const after = yield* learnedModelOptions.get;
        if (before.sharedOptions !== after.sharedOptions || before.models !== after.models) {
          yield* notify;
        }
      }),
      onRateLimited: Effect.fn("Mistral.onRateLimited")(function* (detail: string) {
        const reset = limits.onRateLimited(detail);
        if (resetTimer) yield* Fiber.interrupt(resetTimer);
        if (reset)
          resetTimer = yield* Effect.sleep(
            Math.max(0, Date.parse(reset) - (yield* Clock.currentTimeMillis)),
          ).pipe(Effect.andThen(notify), Effect.forkIn(scope));
        yield* notify;
      }),
      onTurnSucceeded: Effect.suspend(() => (limits.onTurnSucceeded() ? notify : Effect.void)),
    })
      .create(input)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: MISTRAL_DRIVER,
              instanceId,
              detail: "Could not build Mistral ACP adapter.",
              cause,
            }),
        ),
      );
    return {
      instanceId,
      driverKind: MISTRAL_DRIVER,
      displayName,
      accentColor,
      enabled,
      continuationIdentity,
      snapshot: {
        ...managed,
        getSnapshot,
        refresh: managed.refresh.pipe(Effect.flatMap(render)),
        streamChanges: Stream.merge(
          managed.streamChanges.pipe(Stream.mapEffect(render)),
          Stream.fromPubSub(changed).pipe(Stream.mapEffect(() => getSnapshot)),
        ),
      },
      orchestrationAdapter,
      textGeneration: {
        generateCommitMessage: unsupported("generateCommitMessage"),
        generatePrContent: unsupported("generatePrContent"),
        generateBranchName: unsupported("generateBranchName"),
        generateThreadTitle: unsupported("generateThreadTitle"),
        generateReviewGuide: unsupported("generateReviewGuide"),
        generateTranscriptionPostProcessing: unsupported("generateTranscriptionPostProcessing"),
      },
    };
  }),
};
