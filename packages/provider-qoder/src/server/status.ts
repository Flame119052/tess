import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import type { QoderSettings } from "../settings.ts";
import { QODER_SUPPORTED_RUNTIME_MODES } from "./acpSupport.ts";
import { parseQoderListModels, qoderModelsFromIds } from "./models.ts";

const QODER_DRIVER_KIND = ProviderDriverKind.make("qoder");
const QODER_PRESENTATION = {
  displayName: "Qoder",
  // Qoder's plan mode produces no proposed-plan card over ACP.
  showInteractionModeToggle: false,
  supportedRuntimeModes: QODER_SUPPORTED_RUNTIME_MODES,
} as const;
const QODER_TOKEN_ENV = "QODER_PERSONAL_ACCESS_TOKEN";
const VERSION_PROBE_TIMEOUT_MS = 10_000;
// The CLI checks the network for both account status and model discovery. On
// an active account either request can take longer than the shared 10s limit.
const QODER_ACCOUNT_TIMEOUT_MS = 30_000;
const SIGN_IN_HINT =
  "Run `qodercli login`, or set a Qoder personal access token for this instance.";

const qoderModels = (settings: QoderSettings, listed: ReadonlyArray<ServerProviderModel> = []) =>
  providerModelsFromSettings(
    listed,
    settings.customModels,
    createModelCapabilities({ optionDescriptors: [] }),
  );

const snapshot = (
  settings: QoderSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
) =>
  buildServerProvider({
    driver: QODER_DRIVER_KIND,
    presentation: QODER_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: qoderModels(settings, listed),
    probe,
  });

export const buildInitialQoderProviderSnapshot = Effect.fn(
  "QoderProvider.buildInitialQoderProviderSnapshot",
)(function* (settings: QoderSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Qoder CLI availability..."
      : "Qoder is disabled in Tess settings.",
  });
});

const runQoderCli = Effect.fn("QoderProvider.runQoderCli")(function* (
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

// Identity fields are hashed locally to detect account switches and never leave the snapshot.
const QoderStatus = Schema.fromJsonString(
  Schema.Struct({
    logged_in: Schema.Boolean,
    auth_error_reason: Schema.optional(Schema.String),
    plan: Schema.optional(Schema.String),
    user_type: Schema.optional(Schema.String),
    email: Schema.optional(Schema.String),
    username: Schema.optional(Schema.String),
    user_id: Schema.optional(Schema.String),
    userId: Schema.optional(Schema.String),
    account_type: Schema.optional(Schema.String),
    auth_source: Schema.optional(Schema.String),
  }),
);
const decodeQoderStatus = Schema.decodeUnknownOption(QoderStatus);

export function qoderLoginKeyFromStatus(stdout: string | undefined): string {
  const trimmed = stdout?.trim() ?? "";
  const parsed = Option.getOrUndefined(decodeQoderStatus(trimmed));
  if (parsed !== undefined) {
    const stable: Array<readonly [string, string]> = [];
    if (parsed.email !== undefined) stable.push(["email", parsed.email]);
    if (parsed.username !== undefined) stable.push(["username", parsed.username]);
    if (parsed.user_id !== undefined) stable.push(["user_id", parsed.user_id]);
    if (parsed.userId !== undefined) stable.push(["userId", parsed.userId]);
    if (parsed.account_type !== undefined) stable.push(["account_type", parsed.account_type]);
    if (parsed.user_type !== undefined) stable.push(["user_type", parsed.user_type]);
    if (parsed.auth_source !== undefined) stable.push(["auth_source", parsed.auth_source]);
    if (stable.length > 0) return bytesToHex(sha256(JSON.stringify(stable)));
  }
  return bytesToHex(sha256(trimmed));
}

const QODER_USER_TYPE_LABELS: Readonly<Record<string, string>> = {
  personal_free: "Free",
  personal_plus: "Plus",
  personal_pro: "Pro",
  personal_professional: "Pro",
  personal_ultimate: "Ultimate",
  team: "Team",
  enterprise: "Enterprise",
};

/**
 * Reads `qodercli status -o json` (Qoder 1.1.114 prints `{"logged_in": false, …}` signed
 * out, exit 0). Output it cannot read is not taken as signed in.
 */
export function qoderAuthFromStatus(
  output: { readonly code: number; readonly stdout: string } | undefined,
  environment: NodeJS.ProcessEnv,
  verifiedModels: boolean | "unavailable" = false,
): ServerProviderAuth {
  const tokenSet = environment[QODER_TOKEN_ENV]?.trim();
  if (tokenSet && verifiedModels === "unavailable") return { status: "unknown" };
  if (tokenSet)
    return verifiedModels
      ? { status: "authenticated", type: "api_key", label: "Qoder access token" }
      : { status: "unauthenticated" };
  if (output === undefined || output.code !== 0) return { status: "unknown" };
  const status = Option.getOrUndefined(decodeQoderStatus(output.stdout.trim()));
  if (status === undefined) return { status: "unknown" };
  if (!status.logged_in) return { status: "unauthenticated" };
  const rawPlan = status.plan?.trim();
  const userType = status.user_type?.trim().toLowerCase();
  const plan = rawPlan || (userType ? QODER_USER_TYPE_LABELS[userType] : undefined);
  return { status: "authenticated", label: plan ? `Qoder ${plan}` : "Qoder account" };
}

export const checkQoderProviderStatus = Effect.fn("checkQoderProviderStatus")(function* (
  settings: QoderSettings,
  command: string,
  environment: NodeJS.ProcessEnv,
  readLimits?: (login: string) => Effect.Effect<ServerProviderUsageLimits | undefined>,
  onListedModels?: (models: ReadonlyArray<ServerProviderModel>) => Effect.Effect<void>,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Qoder is disabled in Tess settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const timeout = (defaultMs: number) =>
    resolveProviderProbeTimeoutMs("qoder", defaultMs, environment);
  const versionResult = yield* runQoderCli(command, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(timeout(VERSION_PROBE_TIMEOUT_MS)),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Qoder CLI (`qodercli`) is not installed or not on PATH."
        : "Failed to run `qodercli --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Qoder CLI is installed but failed to run.",
    });
  }

  const statusResult = yield* runQoderCli(command, ["status", "-o", "json"], probeEnvironment).pipe(
    Effect.timeoutOption(timeout(QODER_ACCOUNT_TIMEOUT_MS)),
    Effect.result,
  );
  const result = Result.isSuccess(statusResult)
    ? Option.getOrUndefined(statusResult.success)
    : undefined;
  const cliAuth = qoderAuthFromStatus(result, environment);
  const tokenSet = Boolean(environment[QODER_TOKEN_ENV]?.trim());
  // The status command reports the saved login. With a token, verify that the CLI accepts a model query.
  const modelOutput =
    tokenSet || cliAuth.status === "authenticated"
      ? yield* runQoderCli(command, ["--list-models"], probeEnvironment).pipe(
          Effect.timeoutOption(timeout(QODER_ACCOUNT_TIMEOUT_MS)),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
  const listed = parseQoderListModels(modelOutput);
  const auth = tokenSet
    ? qoderAuthFromStatus(
        result,
        environment,
        modelOutput === undefined ? "unavailable" : listed !== undefined,
      )
    : cliAuth;
  if (auth.status !== "authenticated") {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: auth.status === "unauthenticated" ? "error" : "warning",
      auth,
      message: tokenSet
        ? auth.status === "unknown"
          ? "Qoder could not check this token. Refresh provider status to retry."
          : "Qoder could not verify this token. Check the access token and try again."
        : auth.status === "unauthenticated"
          ? `Qoder CLI is installed but not signed in. ${SIGN_IN_HINT}`
          : "Could not confirm the Qoder sign-in. Run `qodercli status` to check.",
    });
  }
  // A token overrides the saved CLI login.
  const usageLimits = readLimits
    ? yield* readLimits(tokenSet ? "token" : qoderLoginKeyFromStatus(result?.stdout))
    : undefined;
  const listedModels = listed === undefined ? undefined : qoderModelsFromIds(listed);
  if (listedModels !== undefined && onListedModels !== undefined) {
    yield* onListedModels(listedModels);
  }
  return snapshot(
    settings,
    checkedAt,
    { installed: true, version, status: "ready", auth, ...(usageLimits ? { usageLimits } : {}) },
    listedModels,
  );
});
