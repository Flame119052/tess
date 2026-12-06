import {
  type OrchestrationV2ShellThreadStatus,
  type TessToolRiskLevel,
  ThreadId,
} from "@t3tools/contracts";
import type { MemorySubject } from "@t3tools/tess-kernel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { TessActivityAwarenessService } from "./TessActivityAwarenessService.ts";
import { TessKernelService } from "./TessKernelService.ts";
import { TessMindService } from "./mind/TessMindService.ts";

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
  /** Verified speaker memory boundary; defaults to "owner" when omitted. */
  readonly speakerSubject?: MemorySubject;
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
const stringifyToolPayload = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const truncate = (value: string, maxChars: number): string =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;

const isShellWorkActive = (status: OrchestrationV2ShellThreadStatus) =>
  status === "queued" ||
  status === "preparing" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

const formatNumberArg = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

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
    const now = DateTime.makeUnsafe(nowMs);
    const date = DateTime.toDateUtc(now);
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
      output: stringifyToolPayload({
        iso: DateTime.formatIso(now),
        localTime,
        localDate,
        timeZone,
      }),
    };
  }),
});

const makeStarterTools = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const mindOption = yield* Effect.serviceOption(TessMindService);
  const activityOption = yield* Effect.serviceOption(TessActivityAwarenessService);
  const kernelOption = yield* Effect.serviceOption(TessKernelService);
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);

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
        output: stringifyToolPayload({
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
          output: stringifyToolPayload({ error: "threadId is required." }),
          isError: true,
        };
      }
      const threadId = ThreadId.make(rawThreadId);
      const messageLimit = formatNumberArg(args.messageLimit, DEFAULT_THREAD_MESSAGE_LIMIT, 1, 20);

      const shellOption = yield* threadManagement.getThreadShell(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new TessToolExecutionError({
              toolName: "read_thread_summary",
              detail: "Failed to read thread shell.",
              cause,
            }),
        ),
      );
      if (shellOption === null) {
        return {
          output: stringifyToolPayload({ error: `Thread ${rawThreadId} was not found.` }),
          isError: true,
        };
      }
      const shell = shellOption;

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
        output: stringifyToolPayload({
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

  const starterTools: TessToolDefinition[] = [
    makeGetCurrentTimeTool(),
    listActiveThreadsTool,
    readThreadSummaryTool,
  ];

  const resolveSubject = (context: TessToolExecutionContext): MemorySubject =>
    context.speakerSubject ?? "owner";

  if (Option.isSome(mindOption)) {
    const mind = mindOption.value;
    starterTools.push({
      name: "search_memory",
      description:
        "Deep-search Tess's full memory store (past conversations, episodic memories, semantic facts, and linked graph entities) using hybrid keyword + semantic search and reranking. Use when the small injected context does not answer a question about past conversations, earlier decisions, preferences, or people, not when the answer is already in context.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Natural-language question or keywords to search across memory.",
          },
          limit: {
            type: "integer",
            description: "Maximum memories to return (1-12, default 6).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      riskLevel: "read",
      execute: Effect.fn("TessTool.search_memory")(function* (args, context) {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return {
            output: stringifyToolPayload({ error: "query is required." }),
            isError: true,
          };
        }
        const subject = resolveSubject(context);
        if (subject === "unknown") {
          return {
            output: stringifyToolPayload({
              hits: [],
              facts: [],
              resolved: [],
              note: "No personal memory is available for an unknown speaker.",
            }),
          };
        }
        const limit = formatNumberArg(args.limit, 6, 1, 12);
        const result = yield* mind.search({ query, limit, subject }).pipe(
          Effect.mapError(
            (cause) =>
              new TessToolExecutionError({
                toolName: "search_memory",
                detail: "Failed to search Tess memory.",
                cause,
              }),
          ),
        );
        return {
          output: stringifyToolPayload({
            hits: result.hits.map((hit) => ({
              id: hit.id,
              text: truncate(hit.text, 320),
              layer: hit.layer,
              relevance: hit.relevance,
              ...(hit.eventAt !== null
                ? { eventAt: DateTime.formatIso(DateTime.makeUnsafe(hit.eventAt)) }
                : {}),
            })),
            facts: result.facts.slice(0, 6).map((fact) => ({
              fact: fact.fact,
              rel: fact.rel,
              ...(fact.validFrom !== null
                ? { validFrom: DateTime.formatIso(DateTime.makeUnsafe(fact.validFrom)) }
                : {}),
            })),
            resolved: result.resolved,
          }),
        };
      }),
    });
  }

  if (Option.isSome(activityOption)) {
    const activity = activityOption.value;
    starterTools.push({
      name: "lookup_timeline",
      description:
        "Look up Krish's local foreground activity timeline (apps, windows, documents, and durations) over a time window. Use for history questions like 'what was I doing at 2pm?' or 'where was that doc?' when the two-line Now block is not enough. Owner only.",
      parameters: {
        type: "object",
        properties: {
          from: {
            type: "string",
            description: "Optional ISO-8601 start timestamp for the time window.",
          },
          to: {
            type: "string",
            description: "Optional ISO-8601 end timestamp for the time window.",
          },
          limit: {
            type: "integer",
            description: "Maximum timeline entries to return (1-30, default 12).",
          },
        },
        additionalProperties: false,
      },
      riskLevel: "read",
      execute: Effect.fn("TessTool.lookup_timeline")(function* (args, context) {
        if (resolveSubject(context) !== "owner") {
          return {
            output: stringifyToolPayload({
              entries: [],
              note: "Activity timeline is private to the owner.",
            }),
          };
        }
        const limit = formatNumberArg(args.limit, 12, 1, 30);
        const from =
          typeof args.from === "string" && args.from.trim().length > 0
            ? args.from.trim()
            : undefined;
        const to =
          typeof args.to === "string" && args.to.trim().length > 0 ? args.to.trim() : undefined;
        const result = yield* activity
          .list({
            limit,
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new TessToolExecutionError({
                  toolName: "lookup_timeline",
                  detail: "Failed to read the activity timeline.",
                  cause,
                }),
            ),
          );
        return { output: stringifyToolPayload(result) };
      }),
    });
  }

  if (Option.isSome(kernelOption)) {
    const kernel = kernelOption.value;
    starterTools.push({
      name: "lookup_knowledge_graph",
      description:
        "Look up structured facts and relationships for a specific person, project, tool, place, or topic in Tess's bi-temporal knowledge graph. Set includeHistory=true to inspect how a fact changed over time (e.g., an earlier city or superseded decision).",
      parameters: {
        type: "object",
        properties: {
          entity: {
            type: "string",
            description: "Name or alias of the person, project, tool, place, or topic to look up.",
          },
          includeHistory: {
            type: "boolean",
            description: "If true, include superseded/historical facts with validity dates.",
          },
        },
        required: ["entity"],
        additionalProperties: false,
      },
      riskLevel: "read",
      execute: Effect.fn("TessTool.lookup_knowledge_graph")(function* (args, context) {
        const entity = typeof args.entity === "string" ? args.entity.trim() : "";
        if (!entity) {
          return {
            output: stringifyToolPayload({ error: "entity is required." }),
            isError: true,
          };
        }
        const subject = resolveSubject(context);
        if (subject === "unknown") {
          return {
            output: stringifyToolPayload({
              entities: [],
              facts: [],
              note: "No personal knowledge graph is available for an unknown speaker.",
            }),
          };
        }
        const includeHistory = args.includeHistory === true;
        const result = yield* kernel
          .run((stores) => {
            const resolved = stores.mind.graph.resolve(entity, subject);
            const entities =
              resolved.status === "resolved"
                ? [resolved.entity]
                : resolved.status === "ambiguous"
                  ? resolved.candidates
                  : stores.mind.graph.mentionedIn(entity, subject, 4);
            const facts = entities.flatMap((entry) =>
              stores.mind.graph.factsAbout(entry.id, { includeHistory }).map((fact) => ({
                entity: entry.name,
                fact: fact.fact,
                rel: fact.rel,
                current: fact.invalidated === null,
                ...(fact.validFrom !== null
                  ? { validFrom: DateTime.formatIso(DateTime.makeUnsafe(fact.validFrom)) }
                  : {}),
                ...(fact.validTo !== null
                  ? { validTo: DateTime.formatIso(DateTime.makeUnsafe(fact.validTo)) }
                  : {}),
              })),
            );
            return {
              status: resolved.status,
              entities: entities.map((e) => ({ name: e.name, kind: e.kind, summary: e.summary })),
              facts: facts.slice(0, 16),
            };
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new TessToolExecutionError({
                  toolName: "lookup_knowledge_graph",
                  detail: "Failed to query the knowledge graph.",
                  cause,
                }),
            ),
          );
        return { output: stringifyToolPayload(result) };
      }),
    });

    starterTools.push({
      name: "lookup_project_memory",
      description:
        "Search project-scoped facts, conventions, and decisions for a specific project (from its project memory store and `.tess/memory.md`). Project facts only, never personal facts. Use when a question asks about another project's rules not present in the injected slice.",
      parameters: {
        type: "object",
        properties: {
          project: {
            type: "string",
            description: "Project title, repo name, or project ID (e.g. 'T3 Code', 'Lira').",
          },
          query: {
            type: "string",
            description: "Optional topic or rule to search within that project's memory.",
          },
          limit: {
            type: "integer",
            description: "Maximum project facts to return (1-10, default 5).",
          },
        },
        required: ["project"],
        additionalProperties: false,
      },
      riskLevel: "read",
      execute: Effect.fn("TessTool.lookup_project_memory")(function* (args) {
        const projectQuery = typeof args.project === "string" ? args.project.trim() : "";
        if (!projectQuery) {
          return {
            output: stringifyToolPayload({ error: "project is required." }),
            isError: true,
          };
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = formatNumberArg(args.limit, 5, 1, 10);
        const shells = yield* projectService.listShells().pipe(Effect.orElseSucceed(() => []));
        const needle = projectQuery.toLocaleLowerCase();
        const matched = shells.find((shell) => {
          if (shell.archivedAt != null) return false;
          const haystack =
            `${shell.id} ${shell.title} ${shell.workspaceRoot} ${shell.repositoryIdentity?.canonicalKey ?? ""}`.toLocaleLowerCase();
          return haystack.includes(needle);
        });
        if (!matched) {
          return {
            output: stringifyToolPayload({
              project: projectQuery,
              found: false,
              facts: [],
              note: `No active project matched "${projectQuery}".`,
            }),
          };
        }
        const storedFacts = yield* kernel
          .run((stores) => {
            const rows = query
              ? stores.memory.recall({ scope: matched.id, query, limit })
              : stores.memory.list(matched.id, limit, false);
            return rows.map((row) => ({
              id: row.id,
              text: truncate(row.text, 280),
              pinned: row.pinned,
            }));
          })
          .pipe(Effect.orElseSucceed(() => []));
        const fileNotes =
          Option.isSome(fsOption) && Option.isSome(pathOption)
            ? yield* fsOption.value
                .readFileString(pathOption.value.join(matched.workspaceRoot, ".tess", "memory.md"))
                .pipe(
                  Effect.map((contents) => truncate(contents.trim(), 1_200)),
                  Effect.orElseSucceed(() => null),
                )
            : null;
        return {
          output: stringifyToolPayload({
            project: matched.title,
            projectId: matched.id,
            found: true,
            facts: storedFacts,
            ...(fileNotes ? { projectMemoryFile: fileNotes } : {}),
          }),
        };
      }),
    });

    starterTools.push({
      name: "proactivity_meter",
      description:
        "Inspect or adjust Krish's learned proactivity meter (overall or per topic). Use when Krish asks how proactive Tess is set to be, wants more or fewer unprompted notes on a topic, or wants to reset a suppressed topic or the whole meter. Owner only.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["read", "nudge", "set", "reset"],
            description:
              "read inspects the meter; nudge shifts it by delta; set sets level 0..1; reset restores neutral.",
          },
          topic: {
            type: "string",
            description: "Optional topic key (omit for overall meter).",
          },
          delta: {
            type: "number",
            description: "For action='nudge': amount to shift (-0.5 to +0.5).",
          },
          level: {
            type: "number",
            description: "For action='set': explicit level from 0 (quiet) to 1 (proactive).",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
      riskLevel: "reversible",
      execute: Effect.fn("TessTool.proactivity_meter")(function* (args, context) {
        if (resolveSubject(context) !== "owner") {
          return {
            output: stringifyToolPayload({ error: "Proactivity meter is private to the owner." }),
            isError: true,
          };
        }
        const action = typeof args.action === "string" ? args.action : "read";
        const topic =
          typeof args.topic === "string" && args.topic.trim().length > 0
            ? args.topic.trim()
            : undefined;
        const state = yield* kernel
          .run((stores) => {
            const meter = stores.mind.proactivity;
            if (action === "nudge") {
              const delta =
                typeof args.delta === "number" && Number.isFinite(args.delta) ? args.delta : 0;
              return meter.nudge({
                delta: Math.max(-0.5, Math.min(0.5, delta)),
                ...(topic ? { topic } : {}),
              });
            }
            if (action === "set") {
              const level =
                typeof args.level === "number" && Number.isFinite(args.level) ? args.level : 0.5;
              return meter.setLevel({ level, ...(topic ? { topic } : {}) });
            }
            if (action === "reset") {
              return meter.reset(topic ? { topic } : {});
            }
            return meter.state();
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new TessToolExecutionError({
                  toolName: "proactivity_meter",
                  detail: "Failed to read or update the proactivity meter.",
                  cause,
                }),
            ),
          );
        return { output: stringifyToolPayload({ meter: state }) };
      }),
    });
  }

  return starterTools;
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
