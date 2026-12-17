import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { QoderSettings } from "../settings.ts";

const QODER_COMMAND = "qodercli";

const VERSION_DIRECTORY = /^\d+(?:\.\d+)*$/;

function compareVersionsDescending(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The Qoder CLI to launch: the configured path, else the newest copy Tess manages under
 * `<baseDir>/tools/qoder/<version>/npm/bin`, else the installer's own locations (the ones
 * Qoder's `qoder` dispatcher checks), else `qodercli` on PATH.
 */
export const resolveQoderExecutable = Effect.fn("QoderExecutable.resolve")(function* (input: {
  readonly settings: Pick<QoderSettings, "binaryPath">;
  readonly baseDir: string;
  readonly home: string;
}): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  if (input.settings.binaryPath) return input.settings.binaryPath;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isFile = (candidate: string) =>
    fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  const managedRoot = path.join(input.baseDir, "tools", "qoder");
  const versions = (yield* fs
    .readDirectory(managedRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])))
    .filter((entry) => VERSION_DIRECTORY.test(entry))
    .toSorted(compareVersionsDescending);
  const candidates = [
    ...versions.map((version) => path.join(managedRoot, version, "npm", "bin", QODER_COMMAND)),
    path.join(input.home, ".local", "bin", QODER_COMMAND),
    path.join(input.home, ".qoder", "bin", QODER_COMMAND, QODER_COMMAND),
  ];
  for (const candidate of candidates) {
    if (yield* isFile(candidate)) return candidate;
  }
  return QODER_COMMAND;
});
