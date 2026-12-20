import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "provider_usage",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 1024;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

interface SearchToolMetadata {
  readonly nameLower: string;
  readonly descriptionLower: string;
  withSchema?: ListedTool;
  compact?: ListedTool;
  withSchemaBytes?: number;
  compactBytes?: number;
}

const searchToolMetadata = new WeakMap<SearchableTool, SearchToolMetadata>();

const metadataFor = (tool: SearchableTool): SearchToolMetadata => {
  const cached = searchToolMetadata.get(tool);
  if (cached !== undefined) return cached;
  const metadata: SearchToolMetadata = {
    nameLower: tool.name.toLowerCase(),
    descriptionLower: tool.description.toLowerCase(),
  };
  searchToolMetadata.set(tool, metadata);
  return metadata;
};

const score = (tool: SearchableTool, terms: ReadonlyArray<string>) => {
  const { nameLower, descriptionLower } = metadataFor(tool);
  let total = 0;
  for (const term of terms) {
    if (term === nameLower) total += 100;
    else if (nameLower.includes(term)) total += 3;
    else if (descriptionLower.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const queryCacheByTools = new WeakMap<
    ReadonlyArray<SearchableTool>,
    {
      readonly allUnconditional: boolean;
      readonly entries: Map<
        string,
        {
          readonly results: ReadonlyArray<ListedTool>;
          readonly found: ReadonlyArray<SearchableTool>;
        }
      >;
    }
  >();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  const touchQueryCache = (
    entries: Map<
      string,
      {
        readonly results: ReadonlyArray<ListedTool>;
        readonly found: ReadonlyArray<SearchableTool>;
      }
    >,
    key: string,
    value: {
      readonly results: ReadonlyArray<ListedTool>;
      readonly found: ReadonlyArray<SearchableTool>;
    },
  ) => {
    entries.delete(key);
    entries.set(key, value);
    for (const oldest of entries.keys()) {
      if (entries.size <= 128) break;
      entries.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fnUntraced(function* (providerSessionId, query, options) {
      const allTools = tools();
      let queryCache = queryCacheByTools.get(allTools);
      if (queryCache === undefined) {
        queryCache = {
          allUnconditional: allTools.every((tool) => tool.isEnabled === undefined),
          entries: new Map(),
        };
        queryCacheByTools.set(allTools, queryCache);
      }
      const cacheKey = `${options?.mode ?? "default"}\0${query}`;
      const revealFound = (found: ReadonlyArray<SearchableTool>) => {
        if (options?.mode !== "deferred-proxy" && found.length > 0) {
          load(
            providerSessionId,
            found.map((tool) => tool.name),
          );
          return announceListChanged();
        }
        return Effect.void;
      };
      if (queryCache.allUnconditional) {
        const cached = queryCache.entries.get(cacheKey);
        if (cached !== undefined) {
          touchQueryCache(queryCache.entries, cacheKey, cached);
          yield* revealFound(cached.found);
          return cached.results;
        }
      }

      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      if (
        options?.mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }

      const topTools: Array<SearchableTool> = [];
      const topScores: Array<number> = [];
      for (const tool of allTools) {
        if (
          tool.name === TOOL_SEARCH ||
          tool.name === TOOL_CALL ||
          (tool.isEnabled !== undefined && !tool.isEnabled())
        ) {
          continue;
        }
        const toolScore = score(tool, terms);
        if (toolScore <= 0) continue;
        let insertAt = topScores.length;
        for (let index = 0; index < topScores.length; index += 1) {
          if (topScores[index]! < toolScore) {
            insertAt = index;
            break;
          }
        }
        topScores.splice(insertAt, 0, toolScore);
        topTools.splice(insertAt, 0, tool);
        if (topTools.length > MAX_RESULTS) {
          topScores.pop();
          topTools.pop();
        }
      }
      const found = topTools;

      let results: ReadonlyArray<ListedTool>;
      if (options?.mode === "deferred-proxy") {
        const listed: Array<ListedTool> = [];
        let usedBytes = 12;
        for (const tool of found) {
          const metadata = metadataFor(tool);
          metadata.withSchema ??= {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          metadata.withSchemaBytes ??= utf8Bytes(metadata.withSchema);
          const commaBytes = listed.length > 0 ? 1 : 0;
          if (usedBytes + metadata.withSchemaBytes + commaBytes <= MAX_PROXY_SCHEMA_BYTES) {
            usedBytes += metadata.withSchemaBytes + commaBytes;
            listed.push(metadata.withSchema);
            continue;
          }
          metadata.compact ??= { name: tool.name, description: tool.description };
          metadata.compactBytes ??= utf8Bytes(metadata.compact);
          if (usedBytes + metadata.compactBytes + commaBytes <= MAX_PROXY_SCHEMA_BYTES) {
            usedBytes += metadata.compactBytes + commaBytes;
            listed.push(metadata.compact);
            continue;
          }
          if (listed.length === 0) {
            listed.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        results = listed;
      } else {
        yield* revealFound(found);
        results = found.map(({ name, description }) => ({ name, description }));
      }
      if (queryCache.allUnconditional) {
        touchQueryCache(queryCache.entries, cacheKey, { results, found });
      }
      return results;
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
