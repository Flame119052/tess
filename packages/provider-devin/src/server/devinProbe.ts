import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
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

/** Snapshot enrichment opens one disposable ACP session to learn the live options. */
export const probeDevinLiveConfiguration = Effect.fn("probeDevinLiveConfiguration")(
  function* (input: {
    readonly settings: DevinSettings;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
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
    const updatedConfigOptions = yield* Ref.make<
      ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined
    >(undefined);
    const modelsAdvertised = yield* Deferred.make<void>();
    yield* runtime.handleSessionUpdate((notification) => {
      const update = notification.update;
      if (
        update.sessionUpdate !== "config_option_update" ||
        findModelConfigOption(update.configOptions) === undefined
      )
        return Effect.void;
      return Ref.set(updatedConfigOptions, update.configOptions).pipe(
        Effect.andThen(Deferred.succeed(modelsAdvertised, undefined)),
        Effect.asVoid,
      );
    });
    const started = yield* runtime.start();
    yield* Effect.addFinalizer(() =>
      runtime
        .deleteSession(started.sessionId)
        .pipe(Effect.timeoutOption(PROBE_SESSION_DELETE_TIMEOUT), Effect.ignore),
    );
    yield* Deferred.await(modelsAdvertised).pipe(Effect.timeoutOption(MODEL_ADVERTISEMENT_GRACE));
    const configOptions =
      (yield* Ref.get(updatedConfigOptions)) ??
      started.sessionSetupResult.configOptions ??
      (yield* runtime.getConfigOptions);
    const modeState =
      (yield* runtime.getModeState) ?? parseSessionModeState(started.sessionSetupResult);
    const initial = normalizeDevinLiveConfiguration(
      configOptions,
      modeState,
      started.sessionSetupResult.models,
    );
    const modelOption = findModelConfigOption(configOptions);
    if (modelOption === undefined) return [initial];
    // Devin advertises SWE Thinking and Speed lazily, even for the session's current model.
    const currentModelId = initial.currentModelId;
    const probeModelIds = [
      ...SWE_MODELS_FOR_OPTIONS,
      ...(currentModelId !== null && currentModelId.startsWith("swe-") ? [currentModelId] : []),
    ];
    const advertised = new Set(initial.models.map((model) => model.id));
    const probedConfigurations: Array<DevinLiveConfiguration> = [];
    const probedIds = new Set<string>();
    for (const modelId of probeModelIds) {
      if (probedIds.has(modelId) || !advertised.has(modelId)) continue;
      probedIds.add(modelId);
      const selected = yield* runtime
        .setConfigOption(modelOption.id, modelId, { resendCurrentValue: true })
        .pipe(Effect.option);
      if (selected._tag === "None") continue;
      const probed = normalizeDevinLiveConfiguration(yield* runtime.getConfigOptions, modeState);
      if (probed.currentModelId === modelId) probedConfigurations.push(probed);
    }
    // Learn the initial selection last so the probe leaves Devin's default unchanged in the picker.
    return [...probedConfigurations, initial];
  },
  Effect.scoped,
  (effect, input) =>
    Effect.timeoutOrElse(effect, {
      duration: resolveProviderProbeTimeoutMs("devin", PROBE_TIMEOUT_MS, input.environment),
      orElse: () => Effect.fail(new DevinProbeTimeoutError()),
    }),
);
