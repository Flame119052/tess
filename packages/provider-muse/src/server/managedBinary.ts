import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const VERSION_SEGMENT = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?$/u;

const isManagedMuseVersionSegment = (segment: string): boolean => VERSION_SEGMENT.test(segment);

export const compareMuseVersionsDescending = (left: string, right: string): number => {
  const tokens = (v: string) => v.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const a = tokens(left);
  const b = tokens(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    const nx = Number(x);
    const ny = Number(y);
    const diff =
      Number.isFinite(nx) && Number.isFinite(ny) && /^\d+$/u.test(x) && /^\d+$/u.test(y)
        ? nx - ny
        : x.localeCompare(y);
    if (diff !== 0) return -diff;
  }
  return 0;
};

const findManagedMuseBinary = Effect.fn("findManagedMuseBinary")(function* (input: {
  readonly baseDir: string;
  readonly platform: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (input.platform === "win32" || input.baseDir.length === 0) return null;
  const isSymlink = (candidate: string) =>
    fs.readLink(candidate).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const toolsDir = path.join(input.baseDir, "tools");
  const root = path.join(toolsDir, "muse");
  if ((yield* isSymlink(toolsDir)) || (yield* isSymlink(root))) return null;
  const entries = yield* fs
    .readDirectory(root)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const versions = entries.filter(isManagedMuseVersionSegment).sort(compareMuseVersionsDescending);
  for (const version of versions) {
    const dir = path.join(root, version);
    if (yield* isSymlink(dir)) continue;
    const dirInfo = yield* fs.stat(dir).pipe(Effect.option);
    if (Option.isNone(dirInfo) || dirInfo.value.type !== "Directory") continue;
    const candidate = path.join(dir, "muse");
    if (yield* isSymlink(candidate)) continue;
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      Number(info.value.size) > 0 &&
      (info.value.mode & 0o111) !== 0
    ) {
      return candidate;
    }
  }
  return null;
});

export const findManagedMuseBinaryOrNull = (input: {
  readonly baseDir: string;
  readonly platform: string;
}): Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path> =>
  findManagedMuseBinary(input).pipe(Effect.orElseSucceed(() => null));

export const resolveMuseBinary = Effect.fn("Muse.resolveBinary")(function* (
  configured: string,
  env: NodeJS.ProcessEnv,
  baseDir: string | undefined,
) {
  const command = configured.trim() || "muse";
  if (
    command !== "muse" ||
    baseDir === undefined ||
    (yield* resolveCommandPath(command, { env })) !== null
  ) {
    return command;
  }
  return (
    (yield* findManagedMuseBinaryOrNull({ baseDir, platform: yield* HostProcess.Platform })) ??
    command
  );
});
