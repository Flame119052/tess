import { ProjectId, TaskFolder, TaskFolderError, TaskFolderRepository } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { volumeAwareProjectPathKeySync, type VolumeRelocationResult } from "./volumeRelocation.ts";

/**
 * The record of each task folder. Reads live here so the services that only need to know where a
 * thread works do not depend on Git; `TaskFolders` owns every change.
 */
export class TaskFolderStore extends Context.Service<
  TaskFolderStore,
  {
    /** The task folder that is, or contains, `target`. */
    readonly findContaining: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>;
    readonly list: Effect.Effect<ReadonlyArray<TaskFolder>, TaskFolderError>;
    readonly put: (taskFolder: TaskFolder) => Effect.Effect<void, TaskFolderError>;
    readonly remove: (root: string) => Effect.Effect<void, TaskFolderError>;
  }
>()("t3/workspace/TaskFolderStore") {}

const TaskFolderRow = Schema.Struct({
  root: Schema.String,
  projectId: ProjectId,
  projectRoot: Schema.String,
  anchor: Schema.String,
  projectPath: Schema.String,
  projectIsWorktree: Schema.BooleanFromBit,
  repositories: Schema.fromJsonString(Schema.Array(TaskFolderRepository)),
});

/** Translate one stored task-folder record as a set, so its paths never mix mount spellings. */
export const operationalTaskFolder = (
  taskFolder: TaskFolder,
  resolvePath: (target: string) => VolumeRelocationResult,
):
  | { readonly ok: true; readonly value: TaskFolder }
  | {
      readonly ok: false;
      readonly resolution: Extract<VolumeRelocationResult, { readonly status: "blocked" }>;
    } => {
  const root = resolvePath(taskFolder.root);
  const projectRoot = resolvePath(taskFolder.projectRoot);
  const anchor = resolvePath(taskFolder.anchor);
  const projectPath = resolvePath(taskFolder.projectPath);
  const repositories = taskFolder.repositories.map((repository) => ({
    repository,
    repositoryPath: resolvePath(repository.repositoryPath),
    worktreePath: resolvePath(repository.worktreePath),
  }));
  for (const resolution of [
    root,
    projectRoot,
    anchor,
    projectPath,
    ...repositories.flatMap((entry) => [entry.repositoryPath, entry.worktreePath]),
  ]) {
    if (resolution.status === "blocked") return { ok: false, resolution };
  }
  return {
    ok: true,
    value: {
      ...taskFolder,
      root: root.path,
      projectRoot: projectRoot.path,
      anchor: anchor.path,
      projectPath: projectPath.path,
      repositories: repositories.map((entry) => ({
        ...entry.repository,
        repositoryPath: entry.repositoryPath.path,
        worktreePath: entry.worktreePath.path,
      })),
    },
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const failed = (cause: unknown) =>
    new TaskFolderError({ operation: "read", detail: "Could not read task folders.", cause });

  // What Git and sandboxes resolve a path to: the nearest real ancestor plus what is missing.
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  const ancestors = (target: string) => {
    const result = [target];
    for (let parent = path.dirname(target); parent !== result.at(-1); parent = path.dirname(parent))
      result.push(parent);
    return result;
  };

  const selectColumns = sql`
    root,
    project_id AS "projectId",
    project_root AS "projectRoot",
    anchor,
    project_path AS "projectPath",
    project_is_worktree AS "projectIsWorktree",
    repositories_json AS "repositories"
  `;

  // Both spellings on both sides: a worktrees directory reached through a symlink is stored as
  // named and as resolved, and a caller may hold either.
  const findRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: TaskFolderRow,
    execute: (candidates) => sql`
      SELECT ${selectColumns} FROM task_folders
      WHERE ${sql.in("root", candidates)} OR ${sql.in("real_root", candidates)}
      ORDER BY length(root) DESC
      LIMIT 1
    `,
  });

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: TaskFolderRow,
    execute: () => sql`SELECT ${selectColumns} FROM task_folders ORDER BY root`,
  });

  // Every send looks a folder up, so lookups use a reader instead of queuing behind event commits.
  // A lookup that finds one of our writes queued keeps the writer, so it waits to see it. Relies on
  // this store being the only writer of task_folders, outside transactions.
  let pendingWrites = 0;
  const writing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => pendingWrites++),
      () => effect,
      () => Effect.sync(() => pendingWrites--),
    );

  const encodeRepositories = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(TaskFolderRepository)),
  );

  const findContaining: TaskFolderStore["Service"]["findContaining"] = Effect.fn(
    "TaskFolderStore.findContaining",
  )(function* (target) {
    if (!path.isAbsolute(target)) return null;
    const named = path.resolve(target);
    const candidates = [
      ...new Set([...ancestors(named), ...ancestors(yield* realLocation(named))]),
    ];
    const query = findRows(candidates);
    const rows = yield* (pendingWrites === 0 ? NodeSqliteClient.readOnly(query) : query).pipe(
      Effect.mapError(failed),
    );
    if (rows[0] !== undefined || !named.startsWith("/Volumes/")) return rows[0] ?? null;
    const targetKey = volumeAwareProjectPathKeySync(named);
    const listQuery = listRows(undefined);
    const allRows = yield* (
      pendingWrites === 0 ? NodeSqliteClient.readOnly(listQuery) : listQuery
    ).pipe(Effect.mapError(failed));
    return (
      allRows
        .toSorted((left, right) => right.root.length - left.root.length)
        .find((row) => {
          const rootKey = volumeAwareProjectPathKeySync(row.root);
          return targetKey === rootKey || targetKey.startsWith(`${rootKey}/`);
        }) ?? null
    );
  });

  const put: TaskFolderStore["Service"]["put"] = Effect.fn("TaskFolderStore.put")(
    function* (taskFolder) {
      const rows = yield* listRows(undefined);
      const rootKey = volumeAwareProjectPathKeySync(taskFolder.root);
      const existing = rows.find((row) => volumeAwareProjectPathKeySync(row.root) === rootKey);
      const storedTaskFolder =
        existing === undefined
          ? taskFolder
          : (() => {
              const samePath = (left: string, right: string) =>
                volumeAwareProjectPathKeySync(left) === volumeAwareProjectPathKeySync(right);
              const storedSpelling = (operational: string, stored: string) =>
                samePath(operational, stored) ? stored : operational;
              const rebaseDescendant = (target: string) =>
                target === taskFolder.root
                  ? existing.root
                  : target.startsWith(`${taskFolder.root}/`)
                    ? `${existing.root}${target.slice(taskFolder.root.length)}`
                    : target;
              return {
                ...taskFolder,
                root: existing.root,
                projectRoot: storedSpelling(taskFolder.projectRoot, existing.projectRoot),
                anchor: storedSpelling(taskFolder.anchor, existing.anchor),
                projectPath: rebaseDescendant(
                  storedSpelling(taskFolder.projectPath, existing.projectPath),
                ),
                repositories: taskFolder.repositories.map((repository) => {
                  const prior = existing.repositories.find((entry) =>
                    samePath(entry.repositoryPath, repository.repositoryPath),
                  );
                  return {
                    ...repository,
                    repositoryPath:
                      prior === undefined
                        ? repository.repositoryPath
                        : storedSpelling(repository.repositoryPath, prior.repositoryPath),
                    worktreePath: rebaseDescendant(
                      prior !== undefined && samePath(prior.worktreePath, repository.worktreePath)
                        ? prior.worktreePath
                        : repository.worktreePath,
                    ),
                  };
                }),
              };
            })();
      const repositories = yield* encodeRepositories(storedTaskFolder.repositories);
      const realRoot = yield* realLocation(storedTaskFolder.root);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO task_folders (
          root, real_root, project_id, project_root, anchor, project_path,
          project_is_worktree, repositories_json, created_at
        ) VALUES (
          ${storedTaskFolder.root}, ${realRoot}, ${storedTaskFolder.projectId},
          ${storedTaskFolder.projectRoot}, ${storedTaskFolder.anchor},
          ${storedTaskFolder.projectPath},
          ${storedTaskFolder.projectIsWorktree ? 1 : 0}, ${repositories}, ${createdAt}
        )
        ON CONFLICT (root) DO UPDATE SET
          real_root = excluded.real_root,
          project_path = excluded.project_path,
          project_is_worktree = excluded.project_is_worktree,
          repositories_json = excluded.repositories_json
      `;
    },
    Effect.mapError(failed),
    writing,
  );

  return TaskFolderStore.of({
    findContaining,
    list: listRows(undefined).pipe(Effect.mapError(failed)),
    put,
    remove: Effect.fn("TaskFolderStore.remove")(function* (root) {
      yield* sql`DELETE FROM task_folders WHERE root = ${root}`.pipe(Effect.mapError(failed));
    }, writing),
  });
});

export const layer = Layer.effect(TaskFolderStore, make);
