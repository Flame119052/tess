import {
  ProviderDriverKind,
  settingsSecretLiteral,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  buildServerProvider,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ChildProcess } from "effect/process";
import type { MistralSettings } from "../settings.ts";
import { readMistralAccount, refreshMistralCatalog, resolveVibeBinary } from "./local.ts";
import type { makeMistralUsageLimitsReader } from "./mistralUsageLimits.ts";

export const MISTRAL_DRIVER = ProviderDriverKind.make("mistral");
export interface LiveCatalog {
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
}
const snapshot = (
  settings: MistralSettings,
  models: ReadonlyArray<ServerProviderModel>,
  probe: ProviderProbeResult,
) =>
  buildServerProvider({
    driver: MISTRAL_DRIVER,
    presentation: { displayName: "Mistral" },
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    models: providerModelsFromSettings(
      models.length
        ? models
        : [
            {
              slug: "default",
              name: "Vibe default",
              isCustom: false,
              capabilities: null,
            },
          ],
      settings.customModels,
      null,
    ),
    probe,
  });

export const initialMistralSnapshot = (settings: MistralSettings) =>
  snapshot(settings, [], {
    installed: false,
    status: "warning",
    version: null,
    auth: { status: "unknown" },
    message: settings.enabled ? "Checking Mistral Vibe availability..." : "Mistral is disabled.",
  });

export const checkMistralProviderStatus = Effect.fn("Mistral.checkProviderStatus")(function* (
  settings: MistralSettings,
  env: NodeJS.ProcessEnv,
  usage: ReturnType<typeof makeMistralUsageLimitsReader>,
) {
  if (!settings.enabled) return initialMistralSnapshot(settings);
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const binary = yield* Effect.promise(() =>
    resolveVibeBinary(settings.binaryPath, env, platform, arch),
  );
  const result = yield* spawnAndCollect(
    binary,
    ChildProcess.make(binary, ["--version"], { env: providerProbeEnvironment(env) }),
  ).pipe(Effect.timeout("10 seconds"), Effect.option);
  const account = yield* Effect.promise(() => readMistralAccount(env));
  const apiKey = account.apiKey;
  // The API key is the only credential T3 holds, so only it can ask Mistral for the current
  // catalog; everything else keeps Vibe's cached copy.
  const refreshedCatalog =
    apiKey === undefined
      ? undefined
      : yield* Effect.promise(() =>
          refreshMistralCatalog({ apiKey, activeModel: account.activeModel }),
        );
  const installed = result._tag === "Some";
  const version = installed ? parseCliVersionResult(result.value) : null;
  // The key is T3's own billing credential, so it never reaches the agent process.
  const settingsKey = settingsSecretLiteral(settings.apiKey);
  const usageLimits = installed
    ? yield* Effect.promise(() => usage.read(account, settingsKey))
    : undefined;
  return snapshot(settings, refreshedCatalog ?? account.models, {
    installed,
    version,
    auth: account.auth,
    status: !version ? "error" : account.auth.status === "authenticated" ? "ready" : "warning",
    ...(!version
      ? { message: "Could not read the vibe-acp version. Check the binary path." }
      : account.auth.status === "unknown"
        ? { message: "Sign in with Vibe or configure MISTRAL_API_KEY." }
        : {}),
    ...(usageLimits ? { usageLimits } : {}),
  });
});
