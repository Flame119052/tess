import { type ServerProviderAuth } from "@t3tools/contracts";
import type { ZCodeSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { ZCODE_PROVIDER } from "./adapter.ts";
import { resolveZCodeBinary } from "./acpSupport.ts";
import { zcodeProviderModels } from "./zcodeLiveModels.ts";

const ZCODE_PRESENTATION = {
  displayName: "ZCode",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as const;

const zcodeModels = (settings: ZCodeSettings) => zcodeProviderModels(settings.customModels);

const snapshot = (settings: ZCodeSettings, checkedAt: string, probe: ProviderProbeResult) =>
  buildServerProvider({
    driver: ZCODE_PROVIDER,
    presentation: ZCODE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: zcodeModels(settings),
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  });

export const buildInitialZCodeProviderSnapshot = Effect.fn(
  "ZCodeProvider.buildInitialZCodeProviderSnapshot",
)(function* (settings: ZCodeSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking ZCode availability..."
      : "ZCode is disabled in T3 Code settings.",
  });
});

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Pure key-shape check for tests and the passive probe. Values are never copied or returned. */
export function zcodeAuthFromCredentialMetadata(input: {
  readonly credentialKeys: ReadonlyArray<string>;
  readonly hasConfigApiKey: boolean;
}): ServerProviderAuth {
  if (input.credentialKeys.includes("zcodejwttoken")) {
    return { status: "authenticated", type: "oauth", label: "ZCode account" };
  }
  if (
    input.hasConfigApiKey ||
    input.credentialKeys.some(
      (key) =>
        key.startsWith("account-provider:coding-plan:account:") &&
        key.endsWith(":api-key") &&
        key.includes(":individual-coding-plan:"),
    )
  ) {
    return { status: "authenticated", type: "api_key", label: "Z.ai Start Plan API key" };
  }
  return input.credentialKeys.length > 0 ? { status: "unknown" } : { status: "unauthenticated" };
}

function parseCredentialMetadata(input: {
  readonly credentialsText: string | undefined;
  readonly configText: string | undefined;
}): { readonly credentialKeys: ReadonlyArray<string>; readonly hasConfigApiKey: boolean } {
  let credentialKeys: string[] = [];
  let hasConfigApiKey = false;
  try {
    if (input.credentialsText !== undefined) {
      credentialKeys = Object.keys(JSON.parse(input.credentialsText));
    }
  } catch {}
  try {
    if (input.configText !== undefined) {
      const provider = object(object(JSON.parse(input.configText)).provider);
      hasConfigApiKey = ["builtin:zai-start-plan", "builtin:zai-coding-plan"].some((key) => {
        const options = object(object(provider[key]).options);
        return typeof options.apiKey === "string" && options.apiKey.trim().length > 0;
      });
    }
  } catch {}
  return { credentialKeys, hasConfigApiKey };
}

const readPassiveAuth = Effect.fn("ZCodeProvider.readPassiveAuth")(function* (
  home: string,
): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const credentialsPath = path.join(home, ".zcode", "v2", "credentials.json");
  const configPath = path.join(home, ".zcode", "v2", "config.json");
  const [credentialsText, configText] = yield* Effect.all([
    fs.readFileString(credentialsPath).pipe(Effect.orElseSucceed(() => undefined)),
    fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => undefined)),
  ]);
  return zcodeAuthFromCredentialMetadata(parseCredentialMetadata({ credentialsText, configText }));
});

const runZCodeVersion = Effect.fn("ZCodeProvider.runZCodeVersion")(function* (
  settings: ZCodeSettings,
  environment: NodeJS.ProcessEnv,
) {
  const binary = resolveZCodeBinary(settings, environment);
  const spawnCommand = yield* resolveSpawnCommand(binary.command, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    binary.command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

export const checkZCodeProviderStatus = Effect.fn("checkZCodeProviderStatus")(function* (
  settings: ZCodeSettings,
  environment: NodeJS.ProcessEnv,
  home: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "ZCode is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runZCodeVersion(settings, probeEnvironment).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("zcode", 10_000, environment)),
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
        ? "ZCode ACP (`zcode-acp-server`) is not installed or not on PATH."
        : "Failed to run `zcode-acp-server --version`.",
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
      message: "ZCode ACP is installed but failed to run.",
    });
  }

  // Passive only: reading key names never opens a session, starts login, or exposes a secret.
  const auth = yield* readPassiveAuth(home);
  return snapshot(settings, checkedAt, {
    installed: true,
    version,
    status:
      auth.status === "authenticated" ? "ready" : auth.status === "unknown" ? "warning" : "error",
    auth,
    ...(auth.status === "authenticated"
      ? {}
      : auth.status === "unknown"
        ? { message: "Could not confirm the ZCode sign-in." }
        : { message: "ZCode is installed but no Z.ai Start Plan credential was found." }),
  });
});
