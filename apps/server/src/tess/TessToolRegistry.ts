import {
  type OrchestrationV2ShellThreadStatus,
  type TessToolRiskLevel,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

export class TessToolNotFoundError extends Schema.TaggedError<TessToolNotFoundError>()(
  "TessToolNotFoundError",
  {
    toolName: Schema.String,
  },
) {
  override get message(): string {
    return `Tess tool "${this.toolName}" is not registered.`;
  }
}

export class TessToolExecutionError extends Schema.TaggedError<TessToolExecutionError>()(
  "TessToolExecutionError",
  {
    toolName: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess tool "${this.toolName}" failed: ${this.detail}`;
  }
}

export type TessToolError = TessToolNotFoundError | TessToolExecutionError;

export interface TessToolExecutionContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
}

export interface TessToolExecutionResult {
  readonly output: string;
  readonly isError?: boolean;
}

export interface TessToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly riskLevel: TessToolRiskLevel;
  readonly describeConfirmation?: (args: Readonly<Record<string, unknown>>) => string;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
    context: TessToolExecutionContext,
  ) => Effect.Effect<TessToolExecutionResult, TessToolExecutionError>;
}

export interface TessToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly riskLevel: TessToolRiskLevel;
}

export class TessToolRegistry extends Context.Service<
  TessToolRegistry,
  {
    readonly register: (tool: TessToolDefinition) => Effect.Effect<void>;
    readonly unregister: (name: string) => Effect.Effect<boolean>;
    readonly get: (name: string) => Effect.Effect<Option.Option<TessToolDefinition>>;
    readonly list: Effect.Effect<ReadonlyArray<TessToolDefinition>>;
    readonly descriptors: Effect.Effect<ReadonlyArray<TessToolDescriptor>>;
    readonly execute: (
      name: string,
      args: Readonly<Record<string, unknown>>,
      context: TessToolExecutionContext,
    ) => Effect.Effect<TessToolExecutionResult, TessToolError>;
  }
>()("t3/tess/TessToolRegistry") {}

const DEFAULT_THREAD_LIST_LIMIT = 15;
const MAX_THREAD_LIST_LIMIT = 40;
const DEFAULT_THREAD_MESSAGE_LIMIT = 8;
const MAX_MESSAGE_SNIPPET_CHARS = 320;

const truncate = (value: string, maxChars: number): string =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;

const formatNumberArg = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

// Tool results are plain text for the agent: serialize output shapes synchronously at module scope.
const stringifyToolOutput = (value: unknown): string => JSON.stringify(value);

const formatLocalDateTime = (nowMs: number) => {
  const date = DateTime.toDate(DateTime.makeUnsafe(nowMs));
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const localTime = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone,
  }).format(date);
  const localDate = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone,
  }).format(date);
  return {
    iso: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    localTime,
    localDate,
    timeZone,
  } as const;
};

// A thread has live orchestration work while it is queued, preparing, starting, running, or waiting.
const isShellWorkActive = (status: OrchestrationV2ShellThreadStatus): boolean =>
  status === "queued" ||
  status === "preparing" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

export const makeGetCurrentTimeTool = (): TessToolDefinition => ({
  name: "get_current_time",
  description: "Returns the current local date, time, weekday, ISO timestamp, and timezone.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  riskLevel: "read",
  execute: Effect.fn("TessTool.get_current_time")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    return {
      output: stringifyToolOutput(formatLocalDateTime(nowMs)),
    };
  }),
});

const makeStarterTools = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;

  const listActiveThreadsTool: TessToolDefinition = {
    name: "list_active_threads",
    description:
      "Lists live T3 Code threads and their current status (running, waiting, idle, errored) across projects.",
    parameters: {
      type: "object",
      properties: {
        onlyRunning: {
          type: "boolean",
          description: "If true, only include threads with active or waiting runs.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of threads to return (1-40, default 15).",
        },
        projectContains: {
          type: "string",
          description: "Optional case-insensitive filter on the project title.",
        },
      },
      additionalProperties: false,
    },
    riskLevel: "read",
    execute: Effect.fn("TessTool.list_active_threads")(function* (args) {
      const onlyRunning = args.onlyRunning === true;
      const limit = formatNumberArg(
        args.limit,
        DEFAULT_THREAD_LIST_LIMIT,
        1,
        MAX_THREAD_LIST_LIMIT,
      );
      const projectFilter =
        typeof args.projectContains === "string" && args.projectContains.trim().length > 0
          ? args.projectContains.trim().toLocaleLowerCase()
          : undefined;

      const [entries, projectShells] = yield* Effect.all([
        threadManagement.listProjectThreads({ includeSubagents: false }).pipe(
          Effect.mapError(
            (cause) =>
              new TessToolExecutionError({
                toolName: "list_active_threads",
                detail: "Failed to list T3 threads.",
                cause,
              }),
          ),
        ),
        projectService.listShells().pipe(Effect.orElseSucceed(() => [])),
      ]);

      const projectTitleById = new Map(
        projectShells.map((project) => [project.id, project.title] as const),
      );

      const filteredEntries = entries.filter((entry) => {
        if (projectFilter === undefined) return true;
        const projectTitle = projectTitleById.get(entry.projectId) ?? "";
        return projectTitle.toLocaleLowerCase().includes(projectFilter);
      });

      const threadIds = filteredEntries.slice(0, MAX_THREAD_LIST_LIMIT).map((entry) => entry.id);
      const snapshot =
        threadIds.length === 0
          ? { threads: [] }
          : yield* threadManagement.getShellSnapshot({ location: "active", threadIds }).pipe(
              Effect.mapError(
                (cause) =>
                  new TessToolExecutionError({
                    toolName: "list_active_threads",
                    detail: "Failed to load thread statuses.",
                    cause,
                  }),
              ),
            );

      const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell] as const));
      const summaries = filteredEntries
        .flatMap((entry) => {
          const shell = shellsById.get(entry.id);
          if (!shell) return [];
          const active = shell.activeRunId !== null || isShellWorkActive(shell.status);
          if (onlyRunning && !active) return [];
          return [
            {
              threadId: shell.id,
              title: shell.title,
              projectTitle: projectTitleById.get(shell.projectId) ?? shell.projectId,
              status: shell.status,
              running: active,
              branch: shell.branch,
              updatedAt: DateTime.formatIso(shell.updatedAt),
              ...(shell.lastError ? { lastError: truncate(shell.lastError, 180) } : {}),
              ...(shell.latestVisibleMessage
                ? {
                    latestMessageRole: shell.latestVisibleMessage.role,
                    latestMessagePreview: truncate(
                      shell.latestVisibleMessage.text.replace(/\s+/g, " ").trim(),
                      160,
                    ),
                  }
                : {}),
            },
          ];
        })
        .slice(0, limit);

      const runningCount = summaries.filter((thread) => thread.running).length;
      return {
        output: stringifyToolOutput({
          total: summaries.length,
          runningCount,
          threads: summaries,
        }),
      };
    }),
  };

  const readThreadSummaryTool: TessToolDefinition = {
    name: "read_thread_summary",
    description: "Reads the status and most recent messages of a specific T3 thread by threadId.",
    parameters: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "The T3 thread ID to inspect.",
        },
        messageLimit: {
          type: "integer",
          description: "Maximum recent messages to include (1-20, default 8).",
        },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
    riskLevel: "read",
    execute: Effect.fn("TessTool.read_thread_summary")(function* (args) {
      const rawThreadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (!rawThreadId) {
        return {
          output: stringifyToolOutput({ error: "threadId is required." }),
          isError: true,
        };
      }
      const threadId = ThreadId.make(rawThreadId);
      const messageLimit = formatNumberArg(args.messageLimit, DEFAULT_THREAD_MESSAGE_LIMIT, 1, 20);

      const shell = yield* threadManagement.getThreadShell(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new TessToolExecutionError({
              toolName: "read_thread_summary",
              detail: "Failed to read thread shell.",
              cause,
            }),
        ),
      );
      if (shell === null) {
        return {
          output: stringifyToolOutput({ error: `Thread ${rawThreadId} was not found.` }),
          isError: true,
        };
      }

      const timeline = yield* threadManagement
        .getTimelinePage(threadId, {
          beforePosition: Number.POSITIVE_INFINITY,
          limit: messageLimit,
          view: "messages",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new TessToolExecutionError({
                toolName: "read_thread_summary",
                detail: "Failed to read thread messages.",
                cause,
              }),
          ),
        );

      const messageIds = timeline.items.flatMap((entry) =>
        entry.item.type === "user_message" || entry.item.type === "assistant_message"
          ? [entry.item.messageId]
          : [],
      );
      const messageMap = new Map<string, { readonly role: string; readonly text: string }>();
      if (messageIds.length > 0) {
        const records = yield* threadManagement
          .getThreadRecords(threadId, ["messages"], { messageIds })
          .pipe(
            Effect.mapError(
              (cause) =>
                new TessToolExecutionError({
                  toolName: "read_thread_summary",
                  detail: "Failed to read message contents.",
                  cause,
                }),
            ),
          );
        for (const message of records.messages) {
          messageMap.set(message.id, { role: message.role, text: message.text });
        }
      }

      const recentMessages = timeline.items.flatMap((entry) => {
        if (entry.item.type !== "user_message" && entry.item.type !== "assistant_message") {
          return [];
        }
        const record = messageMap.get(entry.item.messageId);
        if (!record) return [];
        return [
          {
            role: record.role,
            text: truncate(record.text.replace(/\s+/g, " ").trim(), MAX_MESSAGE_SNIPPET_CHARS),
          },
        ];
      });

      return {
        output: stringifyToolOutput({
          threadId: shell.id,
          title: shell.title,
          status: shell.status,
          running: shell.activeRunId !== null || isShellWorkActive(shell.status),
          branch: shell.branch,
          updatedAt: DateTime.formatIso(shell.updatedAt),
          ...(shell.lastError ? { lastError: truncate(shell.lastError, 240) } : {}),
          recentMessages,
        }),
      };
    }),
  };

  return [makeGetCurrentTimeTool(), listActiveThreadsTool, readThreadSummaryTool] as const;
});

const makeRegistry = Effect.fn("TessToolRegistry.make")(function* (
  initialTools: ReadonlyArray<TessToolDefinition>,
) {
  const toolsRef = yield* Ref.make(
    new Map<string, TessToolDefinition>(initialTools.map((tool) => [tool.name, tool])),
  );

  const register: TessToolRegistry["Service"]["register"] = (tool) =>
    Ref.update(toolsRef, (current) => new Map(current).set(tool.name, tool));

  const unregister: TessToolRegistry["Service"]["unregister"] = (name) =>
    Ref.modify(toolsRef, (current) => {
      if (!current.has(name)) return [false, current] as const;
      const next = new Map(current);
      next.delete(name);
      return [true, next] as const;
    });

  const get: TessToolRegistry["Service"]["get"] = (name) =>
    Ref.get(toolsRef).pipe(Effect.map((map) => Option.fromUndefinedOr(map.get(name))));

  const list: TessToolRegistry["Service"]["list"] = Ref.get(toolsRef).pipe(
    Effect.map((map) => [...map.values()]),
  );

  const descriptors: TessToolRegistry["Service"]["descriptors"] = list.pipe(
    Effect.map((tools) =>
      tools.map(({ name, description, parameters, riskLevel }) => ({
        name,
        description,
        parameters,
        riskLevel,
      })),
    ),
  );

  const execute: TessToolRegistry["Service"]["execute"] = Effect.fn("TessToolRegistry.execute")(
    function* (name, args, context) {
      const maybeTool = yield* get(name);
      if (Option.isNone(maybeTool)) {
        return yield* new TessToolNotFoundError({ toolName: name });
      }
      return yield* maybeTool.value.execute(args, context);
    },
  );

  return TessToolRegistry.of({
    register,
    unregister,
    get,
    list,
    descriptors,
    execute,
  });
});

export const layer = Layer.effect(
  TessToolRegistry,
  makeStarterTools.pipe(Effect.flatMap(makeRegistry)),
);

export const layerWithTools = (tools: ReadonlyArray<TessToolDefinition>) =>
  Layer.effect(TessToolRegistry, makeRegistry(tools));
