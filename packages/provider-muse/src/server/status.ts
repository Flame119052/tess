import {
  ServerProviderModel,
  type ServerProviderAuth,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import { MuseSubscriptionUsage } from "./protocol.ts";
import { museUsageToLimits } from "./usageLimits.ts";
import {
  discoverMuseModels,
  museModelCapabilities,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type CommandResult,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  usageLimitsReportedDuringTurn: true,
  // Muse has no accept-edits mode.
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in Tess settings.",
    },
  });
});

const runMuseCli = Effect.fn("runMuseCli")(function* (
  settings: MuseSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, args, {
    env: environment,
  });
  return yield* spawnAndCollect(
    settings.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd ? { cwd } : {}),
    }),
  );
});

const MUSE_SIGN_OUT_STDERR = "muse usage: not logged in: run `muse login` first";
const usageFields = MuseSubscriptionUsage.fields;
const decodeMuseCliUsageReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      allowance: Schema.NullOr(
        Schema.Struct({
          asOfMs: usageFields.observedAtMs,
          source: Schema.Literals(["mint", "subscription"]),
          tier: usageFields.tier,
          window: Schema.Struct({
            ...usageFields.window.fields,
            windowDurationMins: Schema.optional(usageFields.window.fields.windowDurationMins),
          }),
          weekly: usageFields.weekly,
        }),
      ),
      hint: Schema.NullOr(Schema.String),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
);

// The launcher's own reason for a successful read that carries no allowance.
const NO_USAGE_REASON = "server_sent_no_usage";

interface MuseSubscriptionProbeResult {
  readonly auth: ServerProviderAuth;
  readonly usageLimits?: ServerProviderUsageLimits;
}

function parseMuseSubscriptionProbe(
  output: CommandResult | undefined,
): MuseSubscriptionProbeResult | undefined {
  if (output === undefined) return undefined;
  if (
    output.code > 0 &&
    output.stdout.trim() === "" &&
    output.stderr.replace(/\r?\n$/, "") === MUSE_SIGN_OUT_STDERR
  )
    return { auth: { status: "unauthenticated" } };
  if (output.code !== 0 || output.stderr.includes(MUSE_SIGN_OUT_STDERR)) return undefined;
  const report = Option.getOrUndefined(decodeMuseCliUsageReport(output.stdout));
  if (!report) return undefined;
  if (report.allowance === null) {
    // The launcher read successfully but the subscription server sent no usage. Muse does
    // this before the first use in a new window, so it is missing data: not a sign-out, and
    // not proof of a signed-in subscription. Stay unknown rather than claim either.
    return report.reason === NO_USAGE_REASON ? { auth: { status: "unknown" } } : undefined;
  }
  if (report.hint !== null || report.reason !== null) return undefined;
  const { asOfMs, tier, window, weekly } = report.allowance;
  const { authLabel, checkedAt, windows } = museUsageToLimits({
    observedAtMs: asOfMs,
    tier,
    window,
    weekly,
  });
  return {
    auth: { status: "authenticated", ...(authLabel ? { label: authLabel } : {}) },
    usageLimits: makeUsageLimits({ checkedAt, windows }),
  };
}

const hasConfiguredMetaApiKey = (environment: NodeJS.ProcessEnv) =>
  Object.entries(environment).some(
    ([name, value]) =>
      name.toUpperCase() === "META_API_KEY" && typeof value === "string" && value.trim() !== "",
  );

/**
 * Passive launcher-subscription probe for `muse usage --json`. Undefined means skipped or
 * inconclusive; only the exact sign-out diagnostic or a complete subscription allowance is proof.
 */
const probeMuseSubscriptionUsage = Effect.fn("probeMuseSubscriptionUsage")(function* (
  settings: MuseSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  if (hasConfiguredMetaApiKey(environment)) return undefined;
  const output = yield* runMuseCli(settings, ["usage", "--json"], environment, cwd).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("muse", AUTH_PROBE_TIMEOUT_MS, environment)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  return parseMuseSubscriptionProbe(output);
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
  usageAccess: Effect.Effect<boolean> = Effect.succeed(false),
) {
  if (!settings.enabled) return yield* makePendingMuseProvider(settings);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = providerProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const versionResult = yield* runMuseCli(settings, ["--version"], museEnvironment, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("muse", DEFAULT_TIMEOUT_MS, museEnvironment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this Tess server host."
        : "Failed to execute Muse Code CLI. Check its binary path on this Tess server host.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      // T3 runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
      // (common after a mise upgrade) refuses to install it; a manual run completes setup.
      message: versionOutput.stderr.includes("installed binary is missing")
        ? "Muse Code has not finished installing. Run `muse --version` on this Tess server host, then refresh its status."
        : /mise/i.test(versionOutput.stderr)
          ? "Muse Code is managed by mise but not installed here. Run `mise install muse` on this Tess server host, then refresh its status."
          : "Muse Code CLI is installed but failed to run.",
    });
  }

  const catalogEffect = discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    // Startup shares the override, so the catalog keeps its 4 seconds on top of it.
    Effect.timeoutOption(resolveMuseStartupTimeoutMs(museEnvironment) + 4_000),
    Effect.result,
  );
  const allowed = yield* usageAccess;
  const [catalog, reading] = yield* Effect.all(
    [
      catalogEffect,
      allowed ? probeMuseSubscriptionUsage(settings, museEnvironment, cwd) : Effect.undefined,
    ],
    { concurrency: "unbounded" },
  );
  const models =
    Result.isSuccess(catalog) && Option.isSome(catalog.success) ? catalog.success.value : [];
  const subscription = reading && (yield* usageAccess) ? reading : undefined;
  if (subscription?.auth.status === "unauthenticated") {
    return snapshot(
      {
        installed: true,
        version,
        status: "error",
        auth: subscription.auth,
        message: "Muse Code is installed but not signed in. Run `muse login` on this machine.",
      },
      models,
    );
  }
  const auth = subscription?.auth ?? { status: "unknown" as const };
  const usageLimits = subscription?.usageLimits;
  if (Result.isFailure(catalog) || Option.isNone(catalog.success)) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth,
      ...(usageLimits ? { usageLimits } : {}),
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this Tess server host.",
    });
  }
  return snapshot(
    {
      installed: true,
      version,
      auth,
      ...(usageLimits ? { usageLimits } : {}),
      ...museCatalogStatus(models.length),
    },
    models,
  );
});

export function museCatalogStatus(modelCount: number) {
  return modelCount > 0
    ? { status: "ready" as const }
    : {
        status: "warning" as const,
        message:
          "Muse Code returned no models. Run `muse login` on this Tess server host and refresh its status.",
      };
}
