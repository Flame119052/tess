import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import {
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { DevinSettings } from "../settings.ts";
import { buildDevinAcpSpawnInput } from "./adapter.ts";
import { DEVIN_CLIENT_CAPABILITIES_META } from "./devinAcp.ts";
import { normalizeDevinLiveConfiguration } from "./devinModelDiscovery.ts";

const PROBE_TIMEOUT_MS = 45_000;
const MODEL_ADVERTISEMENT_GRACE = "5 seconds";
const PROBE_SESSION_DELETE_TIMEOUT = "5 seconds";

/**
 * Opens one disposable Devin ACP session to read its live catalog. Passive health checks never call
 * this; only snapshot enrichment does, after the passive check has already completed.
 */
class DevinProbeTimeoutError extends Schema.TaggedError<
  DevinProbeTimeoutError,
  { readonly brand: unique symbol }
>()("DevinProbeTimeoutError", {}) {}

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
      if (update.sessionUpdate !== "config_option_update") return Effect.void;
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
    return normalizeDevinLiveConfiguration(
      configOptions,
      modeState,
      started.sessionSetupResult.models,
    );
  },
  Effect.scoped,
  (effect, input) =>
    Effect.timeoutOrElse(effect, {
      duration: resolveProviderProbeTimeoutMs("devin", PROBE_TIMEOUT_MS, input.environment),
      orElse: () => Effect.fail(new DevinProbeTimeoutError()),
    }),
);
