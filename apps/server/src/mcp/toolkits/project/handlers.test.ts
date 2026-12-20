// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import { type ProviderBlock, ProviderBlocks } from "../../../provider/ProviderBlocks.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  type RepositoryIdentity,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as VolumeRelocation from "../../../workspace/volumeRelocation.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as HandoffGit from "../../../peer/handoff/HandoffGit.ts";
import * as ComputeService from "../../../peer/ComputeService.ts";
import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  /** What a fresh probe of a provider reports; defaults to `providers`. */
  readonly refreshedProviders?: ReadonlyArray<ServerProvider>;
  readonly routingProviders?: ReadonlyArray<ServerProvider>;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
      refreshInstance: () => Effect.succeed(input.refreshedProviders ?? input.providers ?? []),
      refreshForRouting: () => Effect.succeed(input.routingProviders ?? input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked
                ? { linked: true, peerEnvironmentId: EnvironmentId.make("environment-box") }
                : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect("a linked Devin helper requires its model in the destination session", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("devin-fixture");
    const cached: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("devin"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      slashCommands: [],
      skills: [],
      models: [
        { slug: "manual", name: "Manual", aliases: ["alias"], isCustom: true, capabilities: null },
      ],
    };
    for (const scenario of [
      { offered: false, delegated: true },
      { offered: true, delegated: true },
      { offered: true, delegated: true, cachedMissing: true },
      { offered: true, delegated: true, workspace: true },
      { offered: true, delegated: true, noAuth: true, blocked: true },
      { offered: true, delegated: true, missingCli: true, blocked: true },
      { offered: true, delegated: true, error: true, blocked: true },
      { offered: true, delegated: true, quota: true, blocked: true },
      { offered: true, delegated: true, quota: true, blocked: true, model: "default" },
      { offered: true, delegated: true, model: "default", runtimeDefault: true, workspace: true },
      {
        offered: true,
        delegated: true,
        model: "default",
        runtimeDefault: true,
        workspace: true,
        quota: true,
        blocked: true,
      },
      { offered: false, delegated: false },
      { offered: true, delegated: false, noAuth: true },
    ]) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const model = "model" in scenario ? scenario.model : "alias";
      const liveModels = scenario.offered
        ? [
            {
              ...cached.models[0]!,
              isCustom: false,
              ...(model === "default" && !("runtimeDefault" in scenario)
                ? { isDefault: true }
                : {}),
            },
          ]
        : [];
      const fresh = {
        ...cached,
        ...("noAuth" in scenario
          ? { auth: { status: "unauthenticated" as const }, status: "error" as const }
          : {}),
        ...("missingCli" in scenario ? { installed: false, status: "error" as const } : {}),
        ...("error" in scenario ? { status: "error" as const } : {}),
        ...("quota" in scenario
          ? {
              usageLimits: {
                checkedAt: cached.checkedAt,
                windows: [
                  {
                    id: "session",
                    kind: "session" as const,
                    label: "Session",
                    usedPercent: 100,
                    resetsAt: "2999-01-01T00:00:00.000Z",
                    modelIds: ["manual"],
                  },
                ],
              },
            }
          : {}),
        ...("runtimeDefault" in scenario && !("workspace" in scenario)
          ? { runtimeDefaultModel: "manual" }
          : {}),
      };
      const live =
        "workspace" in scenario
          ? {
              ...fresh,
              models: [],
              workspaceSnapshots: [
                {
                  cwd: "/projects/client-target",
                  checkedAt: cached.checkedAt,
                  models: liveModels,
                  slashCommands: [],
                  skills: [],
                  ...("runtimeDefault" in scenario ? { runtimeDefaultModel: "manual" } : {}),
                },
              ],
            }
          : { ...fresh, models: liveModels };
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        linked: true,
        providers: [
          "cachedMissing" in scenario
            ? { ...cached, models: [{ ...cached.models[0]!, slug: "other", aliases: [] }] }
            : model === "default"
              ? {
                  ...cached,
                  models: [
                    ...cached.models,
                    { slug: "default", name: "Default", isCustom: false, capabilities: null },
                  ],
                }
              : cached,
        ],
        routingProviders: [live],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", {
          title: "Helper",
          projectId,
          message: "Review.",
          modelSelection: { instanceId, model },
          ...(scenario.delegated
            ? {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("environment-host"),
                  threadId: ThreadId.make("thread:host"),
                  title: "Host",
                },
              }
            : {}),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;
      if (scenario.delegated && (!scenario.offered || "blocked" in scenario)) {
        expect(result).toMatchObject({
          code: "blocked" in scenario ? "provider_unavailable" : "model_unavailable",
        });
        expect(launched).toHaveLength(0);
      } else {
        expect(launched).toHaveLength(1);
        expect(launched[0]?.modelSelection.model).toBe(model);
      }
    }
  }),
);

it.effect("a launch that starts work refuses a signed-out or used-up provider", () =>
  Effect.gen(function* () {
    const ready: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const signedOut: ServerProvider = {
      ...ready,
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Claude could not authenticate. Run `claude auth login` on this machine.",
    };
    const usedUp: ServerProvider = {
      ...ready,
      usageLimits: {
        checkedAt: "2026-01-01T00:00:00Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "2999-01-01T00:00:00.000Z",
          },
        ],
      },
    };
    const launchWith = (
      providers: ReadonlyArray<ServerProvider>,
      message: string | undefined,
      refreshedProviders?: ReadonlyArray<ServerProvider>,
      learned?: ProviderBlock,
    ) =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const harness = clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers,
          ...(refreshedProviders === undefined ? {} : { refreshedProviders }),
        });
        const { projectId, modelSelection } = harness;
        const dependencies = Layer.merge(
          harness.dependencies,
          Layer.succeed(ProviderBlocks, { observe: () => undefined, find: () => learned }),
        );
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            title: "Helper",
            projectId,
            modelSelection,
            ...(message === undefined ? {} : { message }),
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => items.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched: launched.length };
      });

    const refusedSignIn = yield* launchWith([signedOut], "Review the diff.");
    expect(refusedSignIn.launched).toBe(0);
    expect(refusedSignIn.result).toMatchObject({
      code: "provider_unavailable",
      message: expect.stringContaining("claude auth login"),
    });
    const refusedQuota = yield* launchWith([usedUp], "Review the diff.");
    expect(refusedQuota.launched).toBe(0);
    expect(refusedQuota.result).toMatchObject({
      code: "provider_unavailable",
      message: expect.stringContaining("until 2999-01-01T00:00:00.000Z"),
    });
    // A thread with no message starts no work, so nothing can fail mid-task.
    expect((yield* launchWith([signedOut], undefined)).launched).toBe(1);
    expect((yield* launchWith([signedOut], "Review the diff.", [ready])).launched).toBe(1);
    const notInstalled = { ...ready, installed: false };
    const refusedInstall = yield* launchWith([notInstalled], "Review the diff.", [notInstalled]);
    expect(refusedInstall.launched).toBe(0);
    expect(refusedInstall.result).toMatchObject({
      code: "provider_unavailable",
      message: expect.stringContaining("not installed on this machine"),
    });
    const refusedLearned = yield* launchWith([ready], "Review the diff.", [ready], {
      instanceId: ready.instanceId,
      model: null,
      kind: "signIn",
      learnedAt: 0,
      until: Date.parse("2999-01-01T00:00:00.000Z"),
      resetKnown: false,
      message: "Claude could not authenticate.",
    });
    expect(refusedLearned.launched).toBe(0);
    expect(refusedLearned.result).toMatchObject({
      code: "provider_unavailable",
      message: expect.stringContaining("could not sign in on this machine's last turn"),
    });
  }),
);

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required");
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const fullAccess = yield* launchAs("full-access");
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
      [{ id: "_t3/session-mode", value: "yolo" }],
    ]);
  }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-alias",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
        worktreePath: alias,
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(dependencies, imports, Layer.mock(HandoffImport.HandoffImport)({})),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("project operation failures report an actionable reason without credentials", () =>
  Effect.gen(function* () {
    const cases = [
      {
        cause: new SourceControlRepositoryError({
          provider: SourceControlProviderKind.make("github"),
          operation: "cloneRepository",
          detail:
            "fatal: unable to access 'https://user:s3cret@github.com/octocat/t3code.git/?access_token=tok123': Could not resolve host: github.com",
        }),
        includes: "Could not resolve host",
        excludes: ["s3cret", "tok123", "user:"],
      },
      {
        cause: new WorkspacePaths.WorkspaceRootNotExistsError({
          workspaceRoot: "/work/missing",
          normalizedWorkspaceRoot: "/work/missing",
        }),
        includes: "createWorkspaceRootIfMissing",
        excludes: [],
      },
      {
        cause: new Error(
          "disk failed token=topsecret at https://user:pw@example.com/repo?token=abc",
        ),
        includes: "disk failed",
        excludes: ["topsecret", "pw", "abc"],
      },
    ] as const;

    for (const item of cases) {
      const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
      const dependencies = Layer.merge(
        harness.dependencies,
        Layer.mock(Project.ProjectService)({
          create: () =>
            Effect.fail(
              new Project.ProjectOperationError({
                operation: "normalize-workspace",
                workspaceRoot: "/projects/client-target",
                cause: item.cause,
              }),
            ),
        }),
      );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const results = yield* toolkit
        .handle("t3_project_create", {
          title: "Clone",
          workspaceRoot: "/projects/client-target",
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      const result = results.at(-1)?.result as { message?: string; code?: string };
      expect(result.code).toBe("orchestration_error");
      expect(result.message).toContain(item.includes);
      expect(result.message).not.toContain("The operation could not be completed.");
      for (const secret of item.excludes) expect(result.message).not.toContain(secret);
    }
  }),
);

it.effect("a linked compute fork launches in its own worktree at the exact base commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-fork-" });
      const repo = path.join(root, "repo");
      const host = path.join(root, "host");
      yield* fileSystem.makeDirectory(repo);
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        workspaceRoot: repo,
        linked: true,
      });
      const gitDriver = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      const run = (cwd: string, args: ReadonlyArray<string>) =>
        gitDriver.execute({ operation: "test.setupRepo", cwd, args });
      yield* run(repo, ["init", "-b", "main"]);
      yield* fileSystem.writeFileString(path.join(repo, "app.ts"), "export const v = 1;\n");
      yield* run(repo, ["add", "."]);
      yield* run(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"]);
      yield* run(root, ["clone", "--quiet", repo, host]);
      yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
      yield* run(host, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "fork me"]);
      const baseCommit = (yield* run(host, ["rev-parse", "HEAD"])).stdout.trim();

      const base = Layer.mergeAll(dependencies, NodeServices.layer, NodeCrypto.layer);
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const layerAll = Layer.mergeAll(
        withGit,
        ComputeService.layer.pipe(Layer.provide(withGit)),
        HandoffImport.layer.pipe(Layer.provide(withGit)),
        PendingUploadOwners.layer,
        VcsProcess.layer.pipe(Layer.provide(withGit)),
      );
      const ctx = yield* Layer.build(layerAll);
      const handoffGit = Context.get(ctx, HandoffGit.HandoffGit);
      const config = Context.get(ctx, ServerConfig.ServerConfig);
      const packed = yield* handoffGit.packCommit({
        cwd: host,
        name: "compute-test",
        outDir: root,
      });
      const scope = Context.get(ctx, McpInvocationContext.McpInvocationContext);
      const attachmentId = createPendingAttachmentId(".bundle");
      const bundlePath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}.bundle`,
      });
      expect(bundlePath).not.toBeNull();
      yield* fileSystem.makeDirectory(path.dirname(bundlePath!), { recursive: true });
      yield* fileSystem.writeFile(bundlePath!, yield* fileSystem.readFile(packed.bundlePath));
      yield* Context.get(ctx, PendingUploadOwners.PendingUploadOwners).record(
        attachmentId,
        McpInvocationContext.pendingUploadOwner(scope),
      );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(Layer.succeedContext(ctx)),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", {
          title: "Forked task",
          projectId,
          message: "Do the work",
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment-host"),
            threadId: ThreadId.make("thread:host-parent"),
            title: "Host parent",
          },
          computeFork: {
            computeId: "compute-test-1",
            attachmentId,
            baseCommit,
            baseBranch: "main",
            resultBranch: "remote/host/compute-test-1",
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      expect(result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
      const strategy = launched[0]!.workspaceStrategy;
      expect(strategy.type).toBe("existing_worktree");
      if (strategy.type !== "existing_worktree") return;
      expect(strategy.worktreePath).toContain("compute-compute-test-1");
      expect(strategy.worktreePath).not.toBe(repo);
      const head = (yield* run(strategy.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
      expect(head).toBe(baseCommit);
      const branch = (yield* run(strategy.worktreePath, [
        "symbolic-ref",
        "--short",
        "HEAD",
      ])).stdout.trim();
      expect(branch).toBe("compute/compute-test-1");
      expect(yield* fileSystem.readFileString(path.join(strategy.worktreePath, "app.ts"))).toBe(
        "export const v = 2;\n",
      );
      const record = yield* Context.get(ctx, ComputeService.ComputeService).forkByThread(
        launched[0]!.threadId!,
      );
      expect(Option.isSome(record)).toBe(true);
      if (Option.isSome(record)) {
        expect(record.value.baseCommit).toBe(baseCommit);
        expect(record.value.resultBranch).toBe("remote/host/compute-test-1");
        expect(record.value.worktreePath).toBe(strategy.worktreePath);
      }
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a linked environment lands its compute result on its branch, once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-land-" });
      const repo = path.join(root, "repo");
      const host = path.join(root, "host");
      yield* fileSystem.makeDirectory(repo);
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        workspaceRoot: repo,
        linked: true,
      });
      const gitDriver = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      const run = (cwd: string, args: ReadonlyArray<string>) =>
        gitDriver.execute({ operation: "test.setupRepo", cwd, args });
      yield* run(repo, ["init", "-b", "main"]);
      yield* fileSystem.writeFileString(path.join(repo, "app.ts"), "export const v = 1;\n");
      yield* run(repo, ["add", "."]);
      yield* run(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"]);
      yield* run(root, ["clone", "--quiet", repo, host]);
      yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
      yield* run(host, [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-qam",
        "worker done",
      ]);

      const layerProjects = Layer.mock(Project.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({
                  id,
                  workspaceRoot: repo,
                  repositoryIdentity: { canonicalKey: "github.com/acme/app" },
                } as unknown as ProjectRecord)
              : Option.none(),
          ),
        listPage: () =>
          Effect.succeed({
            projects: [
              {
                id: projectId,
                workspaceRoot: repo,
                repositoryIdentity: { canonicalKey: "github.com/acme/app" },
              },
            ],
            nextCursor: null,
          } as never),
        workspaceScanDirectory: Effect.succeed,
      });
      const base = Layer.mergeAll(
        dependencies,
        layerProjects,
        NodeServices.layer,
        NodeCrypto.layer,
      );
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const layerAll = Layer.mergeAll(
        withGit,
        ComputeService.layer.pipe(Layer.provide(withGit)),
        HandoffImport.layer.pipe(Layer.provide(withGit)),
        PendingUploadOwners.layer,
        VcsProcess.layer.pipe(Layer.provide(withGit)),
      );
      const ctx = yield* Layer.build(layerAll);
      const handoffGit = Context.get(ctx, HandoffGit.HandoffGit);
      const config = Context.get(ctx, ServerConfig.ServerConfig);
      const packed = yield* handoffGit.pack({ cwd: host, handoffId: "land-1", outDir: root });
      yield* Context.get(ctx, ComputeService.ComputeService).registerDelegation({
        computeId: "land-1",
        environmentId: "environment-box",
        resultBranch: "remote/box/land-1",
      });
      const scope = Context.get(ctx, McpInvocationContext.McpInvocationContext);
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(Layer.succeedContext(ctx)),
          ),
        ),
      );
      const landOnce = Effect.gen(function* () {
        const attachmentId = createPendingAttachmentId(".bundle");
        const bundlePath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: `${attachmentId}.bundle`,
        });
        yield* fileSystem.makeDirectory(path.dirname(bundlePath!), { recursive: true });
        yield* fileSystem.writeFile(bundlePath!, yield* fileSystem.readFile(packed.bundlePath));
        yield* Context.get(ctx, PendingUploadOwners.PendingUploadOwners).record(
          attachmentId,
          McpInvocationContext.pendingUploadOwner(scope),
        );
        return (yield* toolkit
          .handle("t3_compute_land", {
            resultId: "land-1",
            sourceEnvironmentId: EnvironmentId.make("environment-box"),
            sourceThreadId: ThreadId.make("thread:box-worker"),
            sourceLabel: "Box",
            repositoryKey: "github.com/acme/app",
            resultBranch: "remote/box/land-1",
            tip: packed.tip,
            snapshot: packed.snapshot,
            status: "completed",
            summary: "Bumped the version.",
            attachmentId,
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      });
      expect(yield* landOnce).toMatchObject({
        resultId: "land-1",
        branch: "remote/box/land-1",
        alreadyLanded: false,
      });
      expect(yield* run(repo, ["rev-parse", "refs/heads/remote/box/land-1"])).toMatchObject({
        stdout: `${packed.snapshot}\n`,
      });
      expect(yield* landOnce).toMatchObject({ alreadyLanded: true });
      const landedRecord = yield* Context.get(ctx, ComputeService.ComputeService).landed("land-1");
      expect(Option.isSome(landedRecord)).toBe(true);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("pending compute results are listed and discardable, with their worktree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-discard-" });
      const repo = path.join(root, "repo");
      const host = path.join(root, "host");
      yield* fileSystem.makeDirectory(repo);
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        workspaceRoot: repo,
        linked: true,
      });
      const gitDriver = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      const run = (cwd: string, args: ReadonlyArray<string>) =>
        gitDriver.execute({ operation: "test.setupRepo", cwd, args });
      yield* run(repo, ["init", "-b", "main"]);
      yield* fileSystem.writeFileString(path.join(repo, "app.ts"), "export const v = 1;\n");
      yield* run(repo, ["add", "."]);
      yield* run(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"]);
      yield* run(root, ["clone", "--quiet", repo, host]);
      yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
      yield* run(host, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "base v2"]);

      const base = Layer.mergeAll(dependencies, NodeServices.layer, NodeCrypto.layer);
      const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
      const layerAll = Layer.mergeAll(
        withGit,
        ComputeService.layer.pipe(Layer.provide(withGit)),
        HandoffImport.layer.pipe(Layer.provide(withGit)),
        PendingUploadOwners.layer,
        VcsProcess.layer.pipe(Layer.provide(withGit)),
      );
      const ctx = yield* Layer.build(layerAll);
      const git = Context.get(ctx, HandoffGit.HandoffGit);
      const compute = Context.get(ctx, ComputeService.ComputeService);
      const packedBase = yield* git.packCommit({ cwd: host, name: "base", outDir: root });
      const worktreePath = path.join(root, "compute-wt");
      yield* git.applyCommit({
        repoRoot: repo,
        worktreePath,
        branch: "compute/d1",
        bundlePath: packedBase.bundlePath,
        tip: packedBase.tip,
      });
      yield* fileSystem.writeFileString(path.join(worktreePath, "app.ts"), "export const v = 3;\n");
      yield* run(worktreePath, [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "--quiet",
        "-am",
        "worker v3",
      ]);
      yield* fileSystem.writeFileString(path.join(worktreePath, ".tess-compute-worktree"), "d1\n");
      const record: ComputeService.ComputeForkRecord = {
        computeId: "d1",
        threadId: "thread:box-worker",
        projectId,
        repoRoot: repo,
        worktreePath,
        branch: "compute/d1",
        baseCommit: packedBase.tip,
        baseBranch: "main",
        hostEnvironmentId: "environment-box",
        hostThreadId: "thread:host-parent",
        resultBranch: "remote/host/d1",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* compute.registerFork(record);
      yield* compute.prepareResult(record, "completed", "worker summary");
      // Another host's pending result on this machine: a linked peer must
      // not see it in its list.
      const otherRecord: ComputeService.ComputeForkRecord = {
        ...record,
        computeId: "d2",
        branch: "compute/d2",
        hostEnvironmentId: "environment-other",
        resultBranch: "remote/other/d2",
      };
      yield* compute.registerFork(otherRecord);
      yield* compute.prepareResult(otherRecord, "completed", "other summary");

      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(Layer.succeedContext(ctx)),
          ),
        ),
      );
      const listed = (yield* toolkit
        .handle("t3_compute_outbox_list", {})
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      expect(listed).toMatchObject({
        entries: [
          {
            resultId: "d1",
            resultBranch: "remote/host/d1",
            status: "completed",
            summary: "worker summary",
            attempts: 0,
          },
        ],
      });
      const discarded = (yield* toolkit
        .handle("t3_compute_outbox_discard", { resultId: "d1" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      expect(discarded).toMatchObject({ resultId: "d1", discarded: true });
      expect(yield* fileSystem.exists(worktreePath)).toBe(false);
      expect(Option.isNone(yield* compute.forkById("d1"))).toBe(true);
      const listedAfter = (yield* toolkit
        .handle("t3_compute_outbox_list", {})
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      expect(listedAfter).toMatchObject({ entries: [] });
      const discardedAgain = (yield* toolkit
        .handle("t3_compute_outbox_discard", { resultId: "d1" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      expect(discardedAgain).toMatchObject({ resultId: "d1", discarded: false });
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const landRefusalFixture = (
  ceiling: "full-access" | "auto-accept-edits",
  repositoryIdentity: RepositoryIdentity = {
    canonicalKey: "github.com/acme/app",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/app.git",
    },
  },
  /** What the checkout's remotes resolve to now, when a resolver is wired at all. */
  resolvedIdentity?: RepositoryIdentity | null,
  options?: {
    readonly extraProjects?: ReadonlyArray<{
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly repositoryIdentity: RepositoryIdentity | null;
    }>;
    readonly resolver?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
    readonly delegationProjectId?: ProjectId;
    readonly onListPage?: () => void;
  },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-compute-land-refuse-" });
    const repo = path.join(root, "repo");
    const host = path.join(root, "host");
    yield* fileSystem.makeDirectory(repo);
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: ceiling,
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const gitDriver = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    const run = (cwd: string, args: ReadonlyArray<string>) =>
      gitDriver.execute({ operation: "test.setupRepo", cwd, args });
    yield* run(repo, ["init", "-b", "main"]);
    yield* fileSystem.writeFileString(path.join(repo, "app.ts"), "export const v = 1;\n");
    yield* run(repo, ["add", "."]);
    yield* run(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"]);
    yield* run(root, ["clone", "--quiet", repo, host]);
    yield* fileSystem.writeFileString(path.join(host, "app.ts"), "export const v = 2;\n");
    yield* run(host, [
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-qam",
      "worker done",
    ]);
    const allProjects = [
      { id: projectId, workspaceRoot: repo, repositoryIdentity },
      ...(options?.extraProjects ?? []),
    ];
    const layerProjects = Layer.mock(Project.ProjectService)({
      getById: (id) => {
        const found = allProjects.find((project) => project.id === id);
        return Effect.succeed(
          found !== undefined ? Option.some(found as unknown as ProjectRecord) : Option.none(),
        );
      },
      listPage: () => {
        options?.onListPage?.();
        return Effect.succeed({
          projects: allProjects,
          nextCursor: null,
        } as never);
      },
      workspaceScanDirectory: Effect.succeed,
    });
    const base = Layer.mergeAll(dependencies, layerProjects, NodeServices.layer, NodeCrypto.layer);
    const withGit = Layer.mergeAll(base, HandoffGit.layer.pipe(Layer.provide(base)));
    const layerAll = Layer.mergeAll(
      withGit,
      ComputeService.layer.pipe(Layer.provide(withGit)),
      HandoffImport.layer.pipe(Layer.provide(withGit)),
      PendingUploadOwners.layer,
      VcsProcess.layer.pipe(Layer.provide(withGit)),
      ...(options?.resolver !== undefined
        ? [Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, options.resolver)]
        : resolvedIdentity === undefined
          ? []
          : [
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(resolvedIdentity),
              }),
            ]),
    );
    const ctx = yield* Layer.build(layerAll);
    const handoffGit = Context.get(ctx, HandoffGit.HandoffGit);
    const config = Context.get(ctx, ServerConfig.ServerConfig);
    const packed = yield* handoffGit.pack({ cwd: host, handoffId: "land-2", outDir: root });
    yield* Context.get(ctx, ComputeService.ComputeService).registerDelegation({
      computeId: "land-2",
      environmentId: "environment-box",
      resultBranch: "remote/box/land-2",
      ...(options?.delegationProjectId === undefined
        ? {}
        : { projectId: options.delegationProjectId }),
    });
    const scope = Context.get(ctx, McpInvocationContext.McpInvocationContext);
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(Layer.succeedContext(ctx)),
        ),
      ),
    );
    const land = (resultBranch: string) =>
      Effect.gen(function* () {
        const attachmentId = createPendingAttachmentId(".bundle");
        const bundlePath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: `${attachmentId}.bundle`,
        });
        yield* fileSystem.makeDirectory(path.dirname(bundlePath!), { recursive: true });
        yield* fileSystem.writeFile(bundlePath!, yield* fileSystem.readFile(packed.bundlePath));
        yield* Context.get(ctx, PendingUploadOwners.PendingUploadOwners).record(
          attachmentId,
          McpInvocationContext.pendingUploadOwner(scope),
        );
        return (yield* toolkit
          .handle("t3_compute_land", {
            resultId: "land-2",
            sourceEnvironmentId: EnvironmentId.make("environment-box"),
            sourceThreadId: ThreadId.make("thread:box-worker"),
            sourceLabel: "Box",
            repositoryKey: "github.com/acme/app",
            resultBranch,
            tip: packed.tip,
            snapshot: packed.snapshot,
            status: "completed",
            summary: "Bumped.",
            attachmentId,
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(ctx))).at(-1)?.result;
      });
    return { land, run, repo, projectId };
  });

it.effect("lands a result keyed by the fork a project records as its origin", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The checkout still records the upstream as its identity and the fork as its origin.
      const { land, run, repo } = yield* landRefusalFixture("full-access", {
        canonicalKey: "github.com/upstream/app",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://github.com/upstream/app.git",
        },
        origin: { canonicalKey: "github.com/acme/app" },
      });
      expect(yield* land("remote/box/land-2")).toMatchObject({
        branch: "remote/box/land-2",
      });
      const branch = yield* run(repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/remote/box/land-2",
      ]).pipe(Effect.option);
      expect(Option.isNone(branch)).toBe(false);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "lands a fork result when the stored identity is stale and the checkout's origin names the fork",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The project record's cached identity names only the upstream; the
        // checkout's own origin remote names the fork the result is keyed by.
        const { land, run, repo } = yield* landRefusalFixture(
          "full-access",
          {
            canonicalKey: "github.com/upstream/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/upstream/app.git",
            },
          },
          {
            canonicalKey: "github.com/upstream/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/upstream/app.git",
            },
            origin: { canonicalKey: "github.com/acme/app" },
          },
        );
        expect(yield* land("remote/box/land-2")).toMatchObject({
          branch: "remote/box/land-2",
        });
        const branch = yield* run(repo, [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/heads/remote/box/land-2",
        ]).pipe(Effect.option);
        expect(Option.isNone(branch)).toBe(false);
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "land refuses a sibling fork's result even when both stored and resolved identities name only the upstream",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { land, run, repo } = yield* landRefusalFixture(
          "full-access",
          {
            canonicalKey: "github.com/upstream/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/upstream/app.git",
            },
          },
          {
            canonicalKey: "github.com/upstream/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/upstream/app.git",
            },
            origin: { canonicalKey: "github.com/sibling/app" },
          },
        );
        expect(yield* land("remote/box/land-2")).toMatchObject({
          code: "invalid_request",
          message:
            "No project here has this repository (github.com/acme/app). The result stays pending there until it does.",
        });
        const branch = yield* run(repo, [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/heads/remote/box/land-2",
        ]).pipe(Effect.option);
        expect(Option.isNone(branch)).toBe(true);
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land rescues a stale resolver only when a fresh lookup runs for the fork root", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls: Array<{ readonly cwd: string; readonly kind: "cached" | "refresh" | "local" }> =
        [];
      const staleIdentity: RepositoryIdentity = {
        canonicalKey: "github.com/upstream/app",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://github.com/upstream/app.git",
        },
      };
      const freshIdentity: RepositoryIdentity = {
        ...staleIdentity,
        origin: {
          canonicalKey: "github.com/acme/app",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const { land, run, repo } = yield* landRefusalFixture(
        "full-access",
        staleIdentity,
        undefined,
        {
          resolver: {
            resolve: (cwd, opts) => {
              calls.push({
                cwd,
                kind: opts?.localOnly ? "local" : opts?.refresh ? "refresh" : "cached",
              });
              return Effect.succeed(
                opts?.refresh || opts?.localOnly ? freshIdentity : staleIdentity,
              );
            },
          },
        },
      );
      expect(yield* land("remote/box/land-2")).toMatchObject({ branch: "remote/box/land-2" });
      expect(calls.some((call) => call.cwd === repo && call.kind === "local")).toBe(true);
      expect(calls.some((call) => call.kind === "refresh")).toBe(false);
      expect(
        Option.isSome(
          yield* run(repo, [
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/heads/remote/box/land-2",
          ]).pipe(Effect.option),
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "land refuses a refreshed/stored collision and keeps refusing on retries within the cooldown",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const freshCalls: Array<string> = [];
        const acmeIdentity: RepositoryIdentity = {
          canonicalKey: "github.com/acme/app",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/app.git",
          },
        };
        const staleUpstream: RepositoryIdentity = {
          canonicalKey: "github.com/upstream/app",
          locator: {
            source: "git-remote",
            remoteName: "upstream",
            remoteUrl: "https://github.com/upstream/app.git",
          },
        };
        const refreshedFork: RepositoryIdentity = {
          ...staleUpstream,
          origin: {
            canonicalKey: "github.com/acme/app",
            remoteUrl: "https://github.com/acme/app.git",
          },
        };
        const secondRepo = "/projects/second-fork";
        const { land, run, repo } = yield* landRefusalFixture(
          "full-access",
          acmeIdentity,
          undefined,
          {
            extraProjects: [
              {
                id: ProjectId.make("project:second-fork"),
                workspaceRoot: secondRepo,
                repositoryIdentity: staleUpstream,
              },
            ],
            resolver: {
              resolve: (cwd, opts) => {
                if (opts?.localOnly) freshCalls.push(cwd);
                if (cwd === secondRepo) {
                  return Effect.succeed(
                    opts?.refresh || opts?.localOnly ? refreshedFork : staleUpstream,
                  );
                }
                return Effect.succeed(acmeIdentity);
              },
            },
          },
        );
        const first = yield* land("remote/box/land-2");
        expect(first).toMatchObject({
          code: "invalid_request",
          message:
            "Several projects here have this repository. The result stays pending there until one is removed or renamed.",
        });
        expect(freshCalls.filter((cwd) => cwd === secondRepo)).toHaveLength(1);
        const second = yield* land("remote/box/land-2");
        expect(second).toMatchObject({
          code: "invalid_request",
          message:
            "Several projects here have this repository. The result stays pending there until one is removed or renamed.",
        });
        // Retry within cooldown reuses the remembered fresh identity with no second probe.
        expect(freshCalls.filter((cwd) => cwd === secondRepo)).toHaveLength(1);
        expect(
          Option.isNone(
            yield* run(repo, [
              "rev-parse",
              "--verify",
              "--quiet",
              "refs/heads/remote/box/land-2",
            ]).pipe(Effect.option),
          ),
        ).toBe(true);
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land skips blocked/offline roots without probing them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const blockedRoot = "/Volumes/Offline/app";
      const probed: Array<string> = [];
      const acmeIdentity: RepositoryIdentity = {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      using _relocation = vi
        .spyOn(VolumeRelocation, "resolveStoredPathSync")
        .mockImplementation((storedPath) =>
          storedPath === blockedRoot
            ? { status: "blocked", path: blockedRoot, reason: "volume-not-mounted" }
            : { status: "unchanged", path: storedPath },
        );
      const { land } = yield* landRefusalFixture("full-access", acmeIdentity, undefined, {
        extraProjects: [
          {
            id: ProjectId.make("project:blocked"),
            workspaceRoot: blockedRoot,
            repositoryIdentity: acmeIdentity,
          },
        ],
        resolver: {
          resolve: (cwd) => {
            probed.push(cwd);
            return Effect.succeed(acmeIdentity);
          },
        },
      });
      expect(yield* land("remote/box/land-2")).toMatchObject({ branch: "remote/box/land-2" });
      expect(probed).not.toContain(blockedRoot);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land performs bounded work across many unrelated projects on repeated returns", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const acmeIdentity: RepositoryIdentity = {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const unrelatedProjects = Array.from({ length: 20 }, (_, index) => ({
        id: ProjectId.make(`project:unrelated-${index}`),
        workspaceRoot: `/projects/unrelated-${index}`,
        repositoryIdentity: {
          canonicalKey: `github.com/other/repo-${index}`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://github.com/other/repo-${index}.git`,
          },
        },
      }));
      const legacyRefreshes: Array<string> = [];
      const legacyLocalFresh: Array<string> = [];
      const legacy = yield* landRefusalFixture("full-access", acmeIdentity, undefined, {
        extraProjects: unrelatedProjects,
        resolver: {
          resolve: (cwd, opts) => {
            if (opts?.localOnly) {
              legacyLocalFresh.push(cwd);
            } else if (opts?.refresh) {
              legacyRefreshes.push(cwd);
            }
            const found = unrelatedProjects.find((p) => p.workspaceRoot === cwd);
            return Effect.succeed(found?.repositoryIdentity ?? acmeIdentity);
          },
        },
      });
      expect(yield* legacy.land("remote/box/land-2")).toMatchObject({
        branch: "remote/box/land-2",
      });
      const firstRunLocalCount = legacyLocalFresh.length;
      expect(legacyRefreshes).toHaveLength(0);
      expect(yield* legacy.land("remote/box/land-2")).toMatchObject({
        branch: "remote/box/land-2",
        alreadyLanded: true,
      });
      // Repeat within cooldown does not re-probe any unrelated project.
      const secondRunUnrelated = legacyLocalFresh
        .slice(firstRunLocalCount)
        .filter((cwd) => cwd !== legacy.repo);
      expect(secondRunUnrelated).toHaveLength(0);
      expect(legacyRefreshes).toHaveLength(0);

      // When delegation records the originating projectId, unrelated projects are not even listed.
      let listCalls = 0;
      const anchoredProbes: Array<string> = [];
      const anchored = yield* landRefusalFixture("full-access", acmeIdentity, undefined, {
        delegationProjectId: ProjectId.make("project:client-target"),
        extraProjects: unrelatedProjects,
        onListPage: () => {
          listCalls += 1;
        },
        resolver: {
          resolve: (cwd) => {
            anchoredProbes.push(cwd);
            return Effect.succeed(acmeIdentity);
          },
        },
      });
      expect(yield* anchored.land("remote/box/land-2")).toMatchObject({
        branch: "remote/box/land-2",
      });
      expect(listCalls).toBe(0);
      expect(anchoredProbes.every((cwd) => cwd === anchored.repo)).toBe(true);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land refuses a stale positive whose origin changed to a sibling fork", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stalePositive: RepositoryIdentity = {
        canonicalKey: "github.com/upstream/app",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://github.com/upstream/app.git",
        },
        origin: {
          canonicalKey: "github.com/acme/app",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const siblingCurrent: RepositoryIdentity = {
        ...stalePositive,
        origin: {
          canonicalKey: "github.com/sibling/app",
          remoteUrl: "https://github.com/sibling/app.git",
        },
      };
      const { land, run, repo } = yield* landRefusalFixture(
        "full-access",
        stalePositive,
        undefined,
        {
          resolver: {
            resolve: (_cwd, opts) =>
              Effect.succeed(opts?.localOnly ? siblingCurrent : stalePositive),
          },
        },
      );
      expect(yield* land("remote/box/land-2")).toMatchObject({
        code: "invalid_request",
        message:
          "No project here has this repository (github.com/acme/app). The result stays pending there until it does.",
      });
      expect(
        Option.isNone(
          yield* run(repo, [
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/heads/remote/box/land-2",
          ]).pipe(Effect.option),
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land refuses a below-full-access peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { land, run, repo } = yield* landRefusalFixture("auto-accept-edits");
      expect(yield* land("remote/box/land-2")).toMatchObject({ code: "capability_denied" });
      const branch = yield* run(repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/remote/box/land-2",
      ]).pipe(Effect.option);
      expect(Option.isNone(branch)).toBe(true);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("land refuses a hostile result branch and never touches main", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { land, run, repo } = yield* landRefusalFixture("full-access");
      const mainBefore = (yield* run(repo, ["rev-parse", "main"])).stdout.trim();
      expect(yield* land("main")).toMatchObject({ code: "invalid_request" });
      expect((yield* run(repo, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);
    }),
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      defaultAutoPull: true,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        // The record keeps its legacy `autoPull: false`; Settings decides whether pulls run.
        getById: (id) =>
          Effect.succeedSome({
            ...deletedProject(id),
            deletedAt: null,
          } as unknown as ProjectRecord),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const result = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(result.at(-1)?.result).toMatchObject({ id: harness.projectId, autoPull: true });
  }),
);
