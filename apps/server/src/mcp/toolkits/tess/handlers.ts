import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { fleetDigest } from "@t3tools/tess-kernel";
import * as Effect from "effect/Effect";
import { TessActivityAwarenessService } from "../../../tess/TessActivityAwarenessService.ts";
import { TessKernelService } from "../../../tess/TessKernelService.ts";
import { TessLiveAwarenessService } from "../../../tess/TessLiveAwarenessService.ts";
import { TessProfileService } from "../../../tess/TessProfileService.ts";
import { TessSessionArchiveService } from "../../../tess/TessSessionArchiveService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, readCaller, unavailable } from "../../threadAccess.ts";
import { TessToolkit } from "./tools.ts";

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  yield* assertLiveCaller(context);
  const { caller, scope } = context;
  const service = yield* TessKernelService;
  if (
    !caller ||
    !scope.thread ||
    scope.thread.subagent ||
    caller.linkOrigin ||
    caller.delegatedFrom ||
    caller.lineage.relationshipToParent === "subagent" ||
    caller.modelSelection.instanceId !== scope.thread.providerInstanceId ||
    !service.retentionOk(scope.thread.providerInstanceId, caller.modelSelection.model)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Tess requires a local thread on an owner-approved retention policy.",
    });
  }
  return {
    service,
    projectId: caller.projectId,
    thread: scope.thread,
    threads: context.threads,
    host: scope.environmentId,
  };
});
const failed = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Tess could not complete this request. For deletion, preview the current matches again.",
  });
export const layer = McpToolAccess.toLayer(TessToolkit, {
  tess_recall: McpToolAccess.readsAsCaller((p) =>
    Effect.gen(function* () {
      const { service, projectId } = yield* access;
      return yield* service
        .run(({ memory }) => ({
          memories: memory.recall({
            scope: projectId,
            query: p.query,
            ...(p.limit !== undefined ? { limit: p.limit } : {}),
            ...(p.embedding ? { embedding: new Float32Array(p.embedding) } : {}),
          }),
        }))
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_remember: McpToolAccess.writesOwnerWork("add a Tess memory", (p) =>
    Effect.gen(function* () {
      const { service, projectId, thread } = yield* access;
      const { embedding, ...fields } = p;
      return yield* service
        .run(({ memory }) => ({
          id: memory.remember({
            ...fields,
            scope: projectId,
            provenance: thread.threadId,
            ...(embedding ? { embedding: new Float32Array(embedding) } : {}),
          }),
        }))
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_memory_list: McpToolAccess.readsAsCaller((p) =>
    Effect.gen(function* () {
      const { service, projectId } = yield* access;
      return yield* service
        .run(({ memory }) => ({ memories: memory.list(projectId, p.limit, p.includeSuperseded) }))
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_memory_edit: McpToolAccess.writesOwnerWork("edit a Tess memory", (p) =>
    Effect.gen(function* () {
      const { service, projectId } = yield* access;
      return yield* service
        .run(({ memory }) => {
          memory.edit(projectId, p.id, p.text);
          return { id: p.id };
        })
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_memory_pin: McpToolAccess.writesOwnerWork("pin a Tess memory", (p) =>
    Effect.gen(function* () {
      const { service, projectId } = yield* access;
      return yield* service
        .run(({ memory }) => {
          memory.pin(projectId, p.id, p.pinned);
          return p;
        })
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_memory_forget: McpToolAccess.writesOwnerWork("erase Tess memories", (p) =>
    Effect.gen(function* () {
      const { service, projectId, thread } = yield* access;
      let deletedIds: readonly string[] = [];
      const result = yield* service
        .run(({ memory }) =>
          memory.forget(projectId, p.selector, p.step, thread.providerSessionId, (deleted) => {
            deletedIds = deleted;
          }),
        )
        .pipe(Effect.mapError(failed));
      if (result.phase === "confirm") {
        if (deletedIds.length > 0)
          yield* (
            service
              // This forget is scoped to the project, so the expansion may not reach another scope.
              .run(({ mind }) => mind.erase({ memoryIds: deletedIds, scopes: [projectId] }))
              .pipe(Effect.mapError(failed))
          );
        yield* service.run(({ database }) => database.checkpoint()).pipe(Effect.mapError(failed));
      }
      return result;
    }),
  ),
  tess_inbox: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { service, projectId } = yield* access;
      return yield* service
        .run(({ genome }) => ({ proposals: genome.inbox(projectId) }))
        .pipe(Effect.mapError(failed));
    }),
  ),
  tess_fleet_digest: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { projectId, threads, host } = yield* access;
      const snapshot = yield* threads
        .getShellSnapshot({ projectId, unsettledOnly: true })
        .pipe(Effect.mapError(unavailable));
      return {
        digest: fleetDigest(
          snapshot.threads
            .filter((t) => t.activeRunId !== null && t.projectId === projectId)
            .map((t) => ({
              threadId: t.id,
              host,
              branch: t.branch ?? "-",
              repository: projectId,
              worktree: t.worktreePath ?? "",
              status: t.status,
              files: [],
            }))
            .slice(0, 10),
        ),
      };
    }),
  ),

  tess_profile_view: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      yield* access;
      const profiles = yield* TessProfileService;
      return yield* profiles.get.pipe(
        Effect.map((profile) => ({ profile })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_profile_update: McpToolAccess.writesOwnerWork("edit the Tess owner profile", (p) =>
    Effect.gen(function* () {
      yield* access;
      const profiles = yield* TessProfileService;
      return yield* profiles.update(p).pipe(
        Effect.map((profile) => ({ profile })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_profile_reset: McpToolAccess.writesOwnerWork("reset the Tess owner profile", () =>
    Effect.gen(function* () {
      yield* access;
      const profiles = yield* TessProfileService;
      return yield* profiles.reset.pipe(
        Effect.map((profile) => ({ profile })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_live_activity: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      yield* access;
      const live = yield* TessLiveAwarenessService;
      return yield* live.state.pipe(Effect.map((state) => ({ state })));
    }),
  ),
  tess_live_activity_set_enabled: McpToolAccess.writesOwnerWork("change Tess live awareness", (p) =>
    Effect.gen(function* () {
      yield* access;
      const live = yield* TessLiveAwarenessService;
      return yield* live.setEnabled(p.enabled).pipe(Effect.map((state) => ({ state })));
    }),
  ),
  tess_live_activity_dismiss: McpToolAccess.writesOwnerWork(
    "dismiss a Tess live activity item",
    (p) =>
      Effect.gen(function* () {
        yield* access;
        const live = yield* TessLiveAwarenessService;
        return yield* live.dismiss(p.activityId).pipe(Effect.mapError(failed));
      }),
  ),
  tess_live_activity_restore: McpToolAccess.writesOwnerWork(
    "restore a Tess live activity item",
    (p) =>
      Effect.gen(function* () {
        yield* access;
        const live = yield* TessLiveAwarenessService;
        return yield* live.restore(p.activityId).pipe(Effect.mapError(failed));
      }),
  ),
  tess_activity_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.status.pipe(
        Effect.map((status) => ({ status })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_activity_list: McpToolAccess.readsAsCaller((p) =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.list(p).pipe(Effect.mapError(failed));
    }),
  ),
  tess_activity_pause: McpToolAccess.writesOwnerWork("pause Tess activity awareness", (p) =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.pause(p.durationMs).pipe(
        Effect.map((status) => ({ status })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_activity_resume: McpToolAccess.writesOwnerWork("resume Tess activity awareness", () =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.resume().pipe(
        Effect.map((status) => ({ status })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_activity_exclude_app: McpToolAccess.writesOwnerWork(
    "exclude an app from Tess activity awareness",
    (p) =>
      Effect.gen(function* () {
        yield* access;
        const activity = yield* TessActivityAwarenessService;
        return yield* activity.exclude(p.app).pipe(
          Effect.map((status) => ({ status })),
          Effect.mapError(failed),
        );
      }),
  ),
  tess_activity_include_app: McpToolAccess.writesOwnerWork(
    "include an app in Tess activity awareness",
    (p) =>
      Effect.gen(function* () {
        yield* access;
        const activity = yield* TessActivityAwarenessService;
        return yield* activity.include(p.app).pipe(
          Effect.map((status) => ({ status })),
          Effect.mapError(failed),
        );
      }),
  ),
  tess_activity_delete: McpToolAccess.writesOwnerWork("delete Tess activity history", (p) =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.deleteRange(p).pipe(Effect.mapError(failed));
    }),
  ),
  tess_activity_deep_look: McpToolAccess.writesOwnerWork(
    "read the focused window with Tess activity awareness",
    (p) =>
      Effect.gen(function* () {
        yield* access;
        const activity = yield* TessActivityAwarenessService;
        return yield* activity
          .deepLook({ keep: p.keep ?? false, maxChars: p.maxChars ?? 4_000 })
          .pipe(Effect.mapError(failed));
      }),
  ),
  tess_activity_rollup: McpToolAccess.writesOwnerWork("roll up Tess activity history", () =>
    Effect.gen(function* () {
      yield* access;
      const activity = yield* TessActivityAwarenessService;
      return yield* activity.rollupNow().pipe(Effect.mapError(failed));
    }),
  ),
  tess_sessions_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      yield* access;
      const archives = yield* TessSessionArchiveService;
      return yield* archives.list.pipe(
        Effect.map((sessions) => ({ sessions })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_sessions_read: McpToolAccess.readsAsCaller((p) =>
    Effect.gen(function* () {
      yield* access;
      const archives = yield* TessSessionArchiveService;
      return yield* archives.read(p.sessionId).pipe(
        Effect.map((session) => ({ session })),
        Effect.mapError(failed),
      );
    }),
  ),
  tess_sessions_delete: McpToolAccess.writesOwnerWork("delete an archived Tess session", (p) =>
    Effect.gen(function* () {
      yield* access;
      const archives = yield* TessSessionArchiveService;
      return yield* archives.delete(p.sessionId).pipe(Effect.mapError(failed));
    }),
  ),
});
