// @effect-diagnostics nodeBuiltinImport:off -- executable discovery must stay synchronous inside the ACP spawn factory.
import type { ZCodeSettings } from "../settings.ts";
import { ZCODE_DEFAULT_MODEL } from "../settings.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const ZCODE_START_PLAN_PROVIDER = "builtin:zai-start-plan";
const ZCODE_ACP_MODE = "edit";

export interface ZCodeBinaryResolution {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly source: "configured" | "launcher" | "path" | "standard" | "fallback";
}

const commandBaseName = (command: string) =>
  command
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase() ?? command.toLowerCase();

/**
 * `zcode-acp-server` is a bin alias that starts the stdio server with no
 * subcommand. `zcode-acp` is the unified CLI and needs its `server` subcommand;
 * the start-plan wrapper already execs the server alias.
 */
export function zcodeServerArgsForCommand(command: string): ReadonlyArray<string> {
  const base = commandBaseName(command);
  if (base === "zcode-acp" || base === "zcode-acp.cmd" || base === "zcode-acp.exe") {
    return ["server"];
  }
  if (base === "cli.js") return ["server"];
  return [];
}

const pathCandidates = (environment: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  (environment.PATH ?? process.env.PATH ?? "")
    .split(platform === "win32" ? ";" : ":")
    .filter((entry) => entry.trim().length > 0);

const executableNamesForPlatform = (platform: NodeJS.Platform) =>
  platform === "win32"
    ? ["zcode-acp-server.cmd", "zcode-acp-server.exe", "zcode-acp-server", "zcode-acp.cmd"]
    : ["zcode-acp-server", "zcode-acp"];

export function resolveZCodeBinary(
  settings: Pick<ZCodeSettings, "binaryPath"> | null | undefined,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): ZCodeBinaryResolution {
  const configured = settings?.binaryPath?.trim();
  if (configured) {
    return {
      command: configured,
      args: zcodeServerArgsForCommand(configured),
      source: "configured",
    };
  }
  const home = environment.HOME || environment.USERPROFILE || NodeOS.homedir();
  const executableNames = executableNamesForPlatform(platform);
  const exists = (candidate: string) => {
    try {
      return NodeFS.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const launcher = NodePath.join(home, ".t3", "tools", "zcode-acp", "zcode-acp-startplan");
  if (exists(launcher)) return { command: launcher, args: [], source: "launcher" };
  for (const directory of pathCandidates(environment, platform)) {
    for (const name of executableNames) {
      const candidate = NodePath.join(directory, name);
      if (exists(candidate)) {
        return { command: candidate, args: zcodeServerArgsForCommand(candidate), source: "path" };
      }
    }
  }
  const standard = [
    NodePath.join("/opt", "homebrew", "bin"),
    NodePath.join("/usr", "local", "bin"),
  ];
  const nvmRoot = NodePath.join(home, ".nvm", "versions", "node");
  try {
    for (const version of NodeFS.readdirSync(nvmRoot).sort().reverse()) {
      standard.push(NodePath.join(nvmRoot, version, "bin"));
    }
  } catch {}
  for (const directory of standard) {
    for (const name of executableNames) {
      const candidate = NodePath.join(directory, name);
      if (exists(candidate)) {
        return {
          command: candidate,
          args: zcodeServerArgsForCommand(candidate),
          source: "standard",
        };
      }
    }
  }
  return { command: "zcode-acp-server", args: [], source: "fallback" };
}

/** Environment the Start Plan bridge needs, with T3's Node pinned for `node:sqlite`. */
export function zcodeAcpEnvironment(
  settings: Pick<ZCodeSettings, "defaultModel"> | null | undefined,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): NodeJS.ProcessEnv {
  const nodePath = process.execPath;
  const nodeDirectory = nodePath.slice(
    0,
    Math.max(0, nodePath.replace(/\\/g, "/").lastIndexOf("/")),
  );
  const separator = platform === "win32" ? ";" : ":";
  const currentPath = environment.PATH ?? process.env.PATH ?? "";
  const pathEntries = currentPath.split(separator).filter((entry) => entry.length > 0);
  const pathWithNode = pathEntries.includes(nodeDirectory)
    ? currentPath
    : [nodeDirectory, ...pathEntries].join(separator);
  return {
    ...environment,
    PATH: pathWithNode,
    ZCODE_PROVIDER: ZCODE_START_PLAN_PROVIDER,
    ZCODE_MODEL: settings?.defaultModel?.trim() || ZCODE_DEFAULT_MODEL,
    ZCODE_ACP_MODE,
    ZCODE_NODE: environment.ZCODE_NODE?.trim() || nodePath,
  };
}

export interface ZCodeAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: Pick<ZCodeSettings, "binaryPath" | "defaultModel"> | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeZCodeAcpRuntime = Effect.fn("ZCodeAcpSupport.makeZCodeAcpRuntime")(function* (
  input: ZCodeAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment = {}, ...runtimeOptions } = input;
  const binary = resolveZCodeBinary(settings, environment);
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: binary.command,
        args: [...binary.args],
        cwd: input.cwd,
        env: zcodeAcpEnvironment(settings, environment),
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
