import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { DevinSettings } from "../settings.ts";

/** The ACP Registry's Devin entry launches `devin acp` on every platform. */
export const DEVIN_ACP_ARGS = ["acp"] as const;

export const isDevinPoolExecutable = (command: string): boolean =>
  command.split(/[/\\\\]/).at(-1) === "devin-pool";

export interface DevinExecutable {
  /** What sessions launch: the override, devin-pool, or the Devin CLI. */
  readonly command: string;
  /** The Devin CLI itself, for `--version`; devin-pool would pick an account first. */
  readonly versionCommand: string;
}

function compareVersionsDescending(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (Number.isFinite(difference) && difference !== 0) return difference;
  }
  return right.localeCompare(left);
}

const VERSION_SEGMENT = /^\d+(?:\.\d+)+$/;

/** The newest `~/.t3/tools/devin/<version>/<platform>/bin/devin`, the build devin-pool runs. */
const findToolsDevin = Effect.fn("DevinExecutable.findToolsDevin")(function* (
  home: string,
  binaryName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(home, ".t3", "tools", "devin");
  const list = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  for (const version of [...(yield* list(root))].sort(compareVersionsDescending)) {
    for (const platform of [...(yield* list(path.join(root, version)))].sort()) {
      const candidate = path.join(root, version, platform, "bin", binaryName);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return { path: candidate, version };
      }
    }
  }
  return undefined;
});

/**
 * Resolves the Devin launch. An explicit `binaryPath` wins; otherwise `~/.local/bin/devin-pool`
 * (only beside a `~/.t3/tools/devin` build, which the wrapper execs), then the newer of the
 * newest tools build and `~/.local/bin/devin`, then `devin` on PATH. Devin's installer links
 * `~/.local/bin/devin` into `…/_versions/<version>/bin`, which gives its version without a run.
 */
export const resolveDevinExecutable = Effect.fn("DevinExecutable.resolve")(function* (
  settings: Pick<DevinSettings, "binaryPath">,
  home: string,
  platform?: NodeJS.Platform,
): Effect.fn.Return<DevinExecutable, never, FileSystem.FileSystem | Path.Path> {
  if (settings.binaryPath) {
    return { command: settings.binaryPath, versionCommand: settings.binaryPath };
  }
  const resolvedPlatform = platform ?? (yield* HostProcess.Platform);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  const binaryName = resolvedPlatform === "win32" ? "devin.exe" : "devin";
  const toolsDevin = yield* findToolsDevin(home, binaryName);
  const pool = path.join(home, ".local", "bin", "devin-pool");
  if (toolsDevin !== undefined && resolvedPlatform !== "win32" && (yield* exists(pool))) {
    return { command: pool, versionCommand: toolsDevin.path };
  }
  const local = path.join(home, ".local", "bin", binaryName);
  if (yield* exists(local)) {
    const linkedVersion = (yield* fs.realPath(local).pipe(Effect.orElseSucceed(() => local)))
      .split(/[\\/]/)
      .findLast((segment) => VERSION_SEGMENT.test(segment));
    if (
      toolsDevin === undefined ||
      (linkedVersion !== undefined &&
        compareVersionsDescending(linkedVersion, toolsDevin.version) < 0)
    ) {
      return { command: local, versionCommand: local };
    }
  }
  if (toolsDevin !== undefined) {
    return { command: toolsDevin.path, versionCommand: toolsDevin.path };
  }
  return { command: "devin", versionCommand: "devin" };
});
