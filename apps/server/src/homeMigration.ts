import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
// oxlint-disable effecttsgo/node-builtin-import -- The migration needs non-following path checks and a same-volume rename.
import * as NodeFS from "node:fs";
// oxlint-disable effecttsgo/node-builtin-import -- The migration needs non-following path checks and a same-volume rename.
import * as NodePath from "node:path";

import { holdServerOwnershipLock } from "./serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "./serverRuntimeState.ts";

export class HomeMigrationError extends Schema.TaggedError<HomeMigrationError>()(
  "HomeMigrationError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

type PathState = "missing" | "directory" | "symlink" | "other";

const isMissingError = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const inspectPath = (path: string): PathState => {
  try {
    const stats = NodeFS.lstatSync(path);
    if (stats.isSymbolicLink()) return "symlink";
    if (stats.isDirectory()) return "directory";
    return "other";
  } catch (error) {
    if (isMissingError(error)) return "missing";
    throw error;
  }
};

const migrationPaths = (homeDirectory: string) => ({
  legacy: NodePath.join(homeDirectory, ".t3"),
  current: NodePath.join(homeDirectory, ".tess"),
  stagingLink: NodePath.join(homeDirectory, ".t3.migrating"),
  lock: NodePath.join(homeDirectory, ".tess-migrate.lock"),
});

const symlinkPointsAtCurrent = (legacy: string, current: string) => {
  try {
    return NodePath.resolve(NodePath.dirname(legacy), NodeFS.readlinkSync(legacy)) === current;
  } catch {
    return false;
  }
};

const inspectMigrationPaths = ({
  legacy,
  current,
  stagingLink,
}: ReturnType<typeof migrationPaths>) => {
  const legacyState = inspectPath(legacy);
  const currentState = inspectPath(current);
  const stagingState = inspectPath(stagingLink);
  if (currentState !== "missing" && currentState !== "directory") {
    throw new Error(`Cannot move the Tess home: ${current} is not a directory.`);
  }
  if (
    stagingState !== "missing" &&
    (stagingState !== "symlink" || !symlinkPointsAtCurrent(stagingLink, current))
  ) {
    throw new Error(`Cannot repair the Tess home link while ${stagingLink} is occupied.`);
  }
  return { legacyState, currentState, stagingState };
};

const migrateDefaultHomeSync = (
  paths: ReturnType<typeof migrationPaths>,
  platform: NodeJS.Platform,
): "fresh" | "migrated" | "already" => {
  const { legacy, current, stagingLink } = paths;
  const { legacyState, currentState, stagingState } = inspectMigrationPaths(paths);
  const link = (linkPath: string) =>
    platform === "win32"
      ? NodeFS.symlinkSync(current, linkPath, "junction")
      : NodeFS.symlinkSync(".tess", linkPath, "dir");
  if (legacyState === "symlink" && symlinkPointsAtCurrent(legacy, current)) {
    if (stagingState === "symlink") NodeFS.unlinkSync(stagingLink);
    return "already";
  }
  if (legacyState === "missing") {
    link(legacy);
    if (stagingState === "symlink") NodeFS.unlinkSync(stagingLink);
    return currentState === "missing" ? "fresh" : "already";
  }
  if (legacyState !== "directory" || currentState !== "missing") {
    throw new Error(
      `Cannot move the Tess home: inspect ${legacy} and ${current}. Both data directories are preserved.`,
    );
  }

  if (stagingState === "missing") link(stagingLink);
  NodeFS.renameSync(legacy, current);
  // An old process may recreate the legacy path. An exclusive link leaves both trees in place.
  link(legacy);
  NodeFS.unlinkSync(stagingLink);
  return "migrated";
};

export const migrateDefaultHome = Effect.fn("homeMigration.migrateDefaultHome")(function* (
  homeDirectory: string,
) {
  const platform = yield* HostProcess.Platform;
  const paths = migrationPaths(homeDirectory);
  const { legacy, current, lock } = paths;
  const attempt = <A>(tryOperation: () => A) =>
    Effect.try({
      try: tryOperation,
      catch: (cause) =>
        new HomeMigrationError({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* holdServerOwnershipLock(NodePath.join(lock, "server-runtime.json"));
      const { legacyState, currentState } = yield* attempt(() => inspectMigrationPaths(paths));
      if (legacyState === "directory") {
        if (currentState === "directory") {
          return yield* new HomeMigrationError({
            reason: `Both ${legacy} and ${current} contain data. Tess left both directories in place.`,
            cause: undefined,
          });
        }
        const stateDirs = [];
        for (const subdir of ["userdata", "dev"]) {
          const stateDir = NodePath.join(legacy, subdir);
          const state = yield* attempt(() => NodeFS.statSync(stateDir, { throwIfNoEntry: false }));
          if (state === undefined) continue;
          if (!state.isDirectory()) {
            return yield* new HomeMigrationError({
              reason: `Cannot move the Tess home while ${stateDir} is not a directory.`,
              cause: undefined,
            });
          }
          stateDirs.push(stateDir);
        }
        for (const stateDir of stateDirs) {
          const runtimePath = NodePath.join(stateDir, "server-runtime.json");
          const acquired = yield* holdServerOwnershipLock(runtimePath).pipe(
            Effect.as(true),
            Effect.catchTags({ ServerAlreadyRunningError: () => Effect.succeed(false) }),
          );
          if (!acquired) return "busy" as const;
          const runtime = yield* readPersistedServerRuntimeState(runtimePath);
          if (
            Option.isSome(runtime) &&
            runtime.value.ownerId === undefined &&
            isProcessAlive(runtime.value.pid)
          ) {
            return yield* new HomeMigrationError({
              reason: `Stop the server using ${stateDir} before moving the Tess home.`,
              cause: undefined,
            });
          }
        }
      }
      return yield* attempt(() => migrateDefaultHomeSync(paths, platform));
    }),
  );
});
