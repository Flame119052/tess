import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  findModelConfigOption,
  parseSessionModeState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";
import {
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { DevinSettings } from "../settings.ts";
import { buildDevinAcpSpawnInput } from "./adapter.ts";
import { DEVIN_CLIENT_CAPABILITIES_META } from "./devinAcp.ts";
import {
  decodeDevinNativeCatalog,
  type DevinLiveConfiguration,
  normalizeDevinLiveConfiguration,
} from "./devinModelDiscovery.ts";

const NATIVE_CATALOG_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 45_000;
const MODEL_ADVERTISEMENT_GRACE = "5 seconds";
const MODEL_ADVERTISEMENT_QUIET = "500 millis";
const FALLBACK_CATALOG_SIZE = 2;
const PROBE_SESSION_DELETE_TIMEOUT = "5 seconds";
const SWE_MODELS_FOR_OPTIONS = ["swe-2-1-medium", "swe-2-flash-medium"] as const;

class DevinProbeTimeoutError extends Schema.TaggedError<
  DevinProbeTimeoutError,
  { readonly brand: unique symbol }
>()("DevinProbeTimeoutError", {}) {}

export const probeDevinNativeCatalog = Effect.fn("probeDevinNativeCatalog")(
  function* (input: {
    readonly settings: DevinSettings;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const environment = providerProbeEnvironment(input.environment);
    const { command } = yield* buildDevinAcpSpawnInput(input.settings, input.cwd, environment);
    const spawn = yield* resolveSpawnCommand(
      command,
      ["models", "list", "--format", "json", "--process-model", "in-process"],
      { env: environment },
    );
    const result = yield* spawnAndCollect(
      command,
      ChildProcess.make(spawn.command, spawn.args, {
        cwd: input.cwd,
        env: environment,
        shell: spawn.shell,
      }),
    );
    if (result.code !== 0) return undefined;
    return yield* decodeDevinNativeCatalog(result.stdout).pipe(
      Effect.orElseSucceed(() => undefined),
    );
  },
  Effect.scoped,
  (effect, input) =>
    Effect.timeoutOrElse(effect, {
      duration: resolveProviderProbeTimeoutMs(
        "devin",
        NATIVE_CATALOG_TIMEOUT_MS,
        input.environment,
      ),
      orElse: () => Effect.fail(new DevinProbeTimeoutError()),
    }),
);

export type DevinProbeSessionRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "handleSessionUpdate"
  | "start"
  | "deleteSession"
  | "getConfigOptions"
  | "getModeState"
  | "setConfigOption"
>;

const advertisedModelCount = (
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) => {
  const modelOption = findModelConfigOption(configOptions);
  return modelOption === undefined ? 0 : flattenSelectChoices(modelOption.options).length;
};

const collectConfigAdvertisements = Effect.fnUntraced(function* (
  updates: Queue.Queue<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>,
  setup: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  sessionModelCount: number,
) {
  let best = setup;
  let count = advertisedModelCount(best);
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(MODEL_ADVERTISEMENT_GRACE);
  const quietMillis = Duration.toMillis(MODEL_ADVERTISEMENT_QUIET);
  while (true) {
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return best;
    // A cold Devin session can offer only Flash and 1.6 before its account catalog arrives.
    const fallback = Math.max(count, sessionModelCount) <= FALLBACK_CATALOG_SIZE;
    const wait = Duration.millis(fallback ? remaining : Math.min(quietMillis, remaining));
    const next = yield* Queue.take(updates).pipe(Effect.timeoutOption(wait));
    if (Option.isNone(next)) return best;
    const size = advertisedModelCount(next.value);
    if (size >= count) {
      best = next.value;
      count = size;
    }
  }
});

/**
 * Starts one disposable session and reads its configuration after the startup advertisement
 * burst settles. Devin can send a fallback model select first and the account catalog later.
 */
export const probeDevinSessionConfigurations = Effect.fn("probeDevinSessionConfigurations")(
  function* (runtime: DevinProbeSessionRuntime, discoverOptions = true) {
    const configUpdates =
      yield* Queue.unbounded<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>();
    yield* runtime.handleSessionUpdate((notification) =>
      notification.update.sessionUpdate === "config_option_update"
        ? Queue.offer(configUpdates, notification.update.configOptions).pipe(Effect.asVoid)
        : Effect.void,
    );
    const started = yield* runtime.start();
    yield* Effect.addFinalizer(() =>
      runtime
        .deleteSession(started.sessionId)
        .pipe(Effect.timeoutOption(PROBE_SESSION_DELETE_TIMEOUT), Effect.ignore),
    );
    const observed = yield* collectConfigAdvertisements(
      configUpdates,
      started.sessionSetupResult.configOptions ?? [],
      started.sessionSetupResult.models?.availableModels.length ?? 0,
    );
    const latest = yield* runtime.getConfigOptions;
    const configOptions =
      latest && advertisedModelCount(latest) >= advertisedModelCount(observed) ? latest : observed;
    const modeState =
      (yield* runtime.getModeState) ?? parseSessionModeState(started.sessionSetupResult);
    const initial = normalizeDevinLiveConfiguration(
      configOptions,
      modeState,
      started.sessionSetupResult.models,
    );
    const modelOption = findModelConfigOption(configOptions);
    if (!discoverOptions || modelOption === undefined) return [initial];
    // Devin advertises SWE Thinking and Speed lazily, even for the session's current model.
    const currentModelId = initial.currentModelId;
    const probeModelIds = [
      ...SWE_MODELS_FOR_OPTIONS,
      ...(currentModelId !== null && currentModelId.startsWith("swe-") ? [currentModelId] : []),
    ];
    const advertised = new Set(initial.models.map((model) => model.id));
    const sessionAdvertised = new Set(
      (started.sessionSetupResult.models?.availableModels ?? []).map((model) => model.modelId),
    );
    const probedConfigurations: Array<DevinLiveConfiguration> = [];
    const probedIds = new Set<string>();
    for (const modelId of probeModelIds) {
      if (probedIds.has(modelId) || !advertised.has(modelId)) continue;
      probedIds.add(modelId);
      // The id came from this session's own advertisement; the runtime's active config
      // report can still be the fallback select while session model state is richer.
      const selected = yield* runtime
        .setConfigOption(modelOption.id, modelId, {
          allowUnlistedValue: sessionAdvertised.has(modelId),
          resendCurrentValue: true,
        })
        .pipe(Effect.option);
      if (selected._tag === "None") continue;
      const probed = normalizeDevinLiveConfiguration(
        yield* runtime.getConfigOptions,
        modeState,
        started.sessionSetupResult.models,
      );
      if (probed.currentModelId === modelId) probedConfigurations.push(probed);
    }
    // Learn the initial selection last so the probe leaves Devin's default unchanged in the picker.
    return [...probedConfigurations, initial];
  },
);

/** Snapshot enrichment opens one disposable ACP session to learn the live options. */
export const probeDevinLiveConfiguration = Effect.fn("probeDevinLiveConfiguration")(
  function* (input: {
    readonly settings: DevinSettings;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly discoverOptions?: boolean;
  }) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const probeEnvironment = providerProbeEnvironment(input.environment);
    const spawn = yield* buildDevinAcpSpawnInput(input.settings, input.cwd, probeEnvironment);
    const runtimeContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        spawn,
        cwd: input.cwd,
        clientCapabilities: {
          auth: { terminal: false },
          elicitation: { url: {} },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          _meta: DEVIN_CLIENT_CAPABILITIES_META,
        },
        clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
        authenticateOnAuthRequired: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Layer.succeed(SecureRandom.SecureRandom, random),
          ),
        ),
      ),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
      Effect.provide(runtimeContext),
    );
    return yield* probeDevinSessionConfigurations(runtime, input.discoverOptions);
  },
  Effect.scoped,
  (effect, input) =>
    Effect.timeoutOrElse(effect, {
      duration: resolveProviderProbeTimeoutMs("devin", PROBE_TIMEOUT_MS, input.environment),
      orElse: () => Effect.fail(new DevinProbeTimeoutError()),
    }),
);
