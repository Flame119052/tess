import { type TessRuntimeSubscriptionStatus, ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  ProviderTessCapability,
  ProviderTessMcpServer,
} from "@t3tools/provider-core/server/tess";
import { TESS_TEXT_TOOL_PROTOCOL } from "@t3tools/provider-core/server/tess";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { TessModelStreamChunk } from "./TessModelClient.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessConnectorService from "./TessConnectorService.ts";

export class TessSubscriptionError extends Schema.TaggedError<
  TessSubscriptionError,
  { readonly brand: unique symbol }
>()("TessSubscriptionError", {
  code: Schema.Literals([
    "not_configured",
    "instance_unknown",
    "instance_disabled",
    "model_unavailable",
    "transport_unavailable",
    "session_failed",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** The tool surface Tess gets in subscription mode: name and when to call it, nothing more. */
export interface TessSubscriptionTool {
  readonly name: string;
  readonly description: string;
}

/** Everything one warm Tess session needs. Deliberately small: a voice turn, not a task. */
export interface TessSubscriptionSessionRequest {
  readonly sessionId: string;
  readonly background?: boolean;
  readonly providerInstanceId: string;
  readonly model: string;
  /** Tess's voice-first constitution plus its tool manifest. Never a coding-agent prompt. */
  readonly systemPrompt: string;
  readonly tools: ReadonlyArray<TessSubscriptionTool>;
  /** Tess-owned MCP connectors for the official CLI to attach; never part of the prompt text. */
  readonly mcpServers?: ReadonlyArray<ProviderTessMcpServer>;
}

/**
 * A CLI session already started against the owner's own subscription. `stream` runs one turn on
 * that running session, so a spoken turn never pays for a cold CLI startup.
 */
export interface TessSubscriptionSession {
  readonly stream: (input: {
    readonly text: string;
  }) => Stream.Stream<TessModelStreamChunk, TessSubscriptionError>;
  /** Ends the underlying session; the driver's own process cleanup happens here. */
  readonly close: Effect.Effect<void>;
}

/** What T3's provider registry knows about a connected instance, reduced to what Tess needs. */
export interface TessSubscriptionInstanceSummary {
  readonly instanceId: string;
  readonly driverKind: string;
  readonly enabled: boolean;
  readonly modelIds: ReadonlyArray<string>;
  /** Provider-owned voice-turn capability. Absence is an explicit unsupported state. */
  readonly tess?: ProviderTessCapability;
}

/**
 * The official provider/CLI driver seam. Production resolves it from T3's provider instance
 * registry; tests hand in a fake. Nothing here talks to a vendor endpoint directly, so a
 * subscription is only ever used through the CLI T3 Code already runs.
 */
export interface TessSubscriptionDriver {
  readonly describe: (input: {
    readonly providerInstanceId: string;
    readonly model: string;
  }) => Effect.Effect<TessSubscriptionInstanceSummary, TessSubscriptionError>;
  readonly openSession: (
    input: TessSubscriptionSessionRequest,
  ) => Effect.Effect<TessSubscriptionSession, TessSubscriptionError>;
}

/**
 * The transport a provider driver supplies: it starts the owner's CLI and adapts its output to
 * Tess's chunk shape. Kept apart from the driver so the registry lookup stays testable without a
 * CLI present.
 */
export interface TessSubscriptionCliTransport {
  readonly openSession: (
    input: TessSubscriptionSessionRequest & { readonly driverKind: string },
  ) => Effect.Effect<TessSubscriptionSession, TessSubscriptionError>;
}

/** What one warm session is, for status and for tests. */
export interface TessSubscriptionWarmState {
  readonly sessionId: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly warmedAt: string;
  readonly promptHash: string;
  readonly turns: number;
}

export interface TessSubscriptionTurnInput extends TessSubscriptionSessionRequest {
  readonly text: string;
}

export class TessSubscriptionAdapter extends Context.Service<
  TessSubscriptionAdapter,
  {
    /** Starts (or reuses) the warm session for a Tess session id. */
    readonly prewarm: (
      input: TessSubscriptionSessionRequest,
    ) => Effect.Effect<TessSubscriptionWarmState, TessSubscriptionError>;
    /** One voice turn on the warm session, warming it first when it is not open yet. */
    readonly streamTurn: (
      input: TessSubscriptionTurnInput,
    ) => Stream.Stream<TessModelStreamChunk, TessSubscriptionError>;
    /** Closes a session and forgets it, so the next turn starts fresh. */
    readonly closeSession: (sessionId: string) => Effect.Effect<boolean>;
    readonly warmSessions: Effect.Effect<ReadonlyArray<TessSubscriptionWarmState>>;
    readonly describe: (input: {
      readonly providerInstanceId: string;
      readonly model: string;
    }) => Effect.Effect<TessSubscriptionInstanceSummary, TessSubscriptionError>;
  }
>()("t3/tess/TessSubscriptionAdapter") {}

/**
 * Tools a coding agent carries and Tess must not be handed: with them stripped, the CLI sees a
 * voice assistant's manifest instead of a repository-editing toolkit.
 */
const CODING_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "apply_patch",
  "bash",
  "edit",
  "edit_file",
  "glob",
  "grep",
  "list_dir",
  "ls",
  "read",
  "read_file",
  "run_command",
  "search_files",
  "semantic_search",
  "shell",
  "task",
  "todo_write",
  "webfetch",
  "web_fetch",
  "write",
  "write_file",
]);

const MAX_TOOL_DESCRIPTION_CHARS = 140;

/** Tess's tool manifest, with coding-agent tooling removed before the CLI ever sees it. */
export function selectTessSubscriptionTools(
  tools: ReadonlyArray<TessToolRegistry.TessToolDescriptor>,
): ReadonlyArray<TessSubscriptionTool> {
  return tools
    .filter((tool) => !CODING_AGENT_TOOL_NAMES.has(tool.name.trim().toLowerCase()))
    .map((tool) => ({
      name: tool.name,
      description: tool.description.trim().slice(0, MAX_TOOL_DESCRIPTION_CHARS),
    }));
}

/**
 * The whole prompt a subscription CLI session gets: the short voice-first constitution Tess
 * already uses, then its own tool manifest. No repository map, no file-editing rules, no shell
 * instructions, so the agent behind the CLI answers as Tess and not as a coding agent.
 */
export function buildTessSubscriptionPrompt(input: {
  readonly systemPrompt: string;
  readonly tools: ReadonlyArray<TessSubscriptionTool>;
}): string {
  const sections = [input.systemPrompt.trim()];
  if (input.tools.length > 0) {
    sections.push(
      [
        "Tools you may call:",
        ...input.tools.map((tool) => `- ${tool.name}: ${tool.description}`),
        "",
        TESS_TEXT_TOOL_PROTOCOL,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/** FNV-1a over the prompt and manifest, so a warm session is reused only for the same prompt. */
export function tessSubscriptionPromptHash(input: {
  readonly systemPrompt: string;
  readonly tools: ReadonlyArray<TessSubscriptionTool>;
  readonly mcpServers?: ReadonlyArray<ProviderTessMcpServer>;
}): string {
  const material = [
    input.systemPrompt,
    ...input.tools.map((tool) => `${tool.name}\u0000${tool.description}`),
    // Credential material is hashed only to invalidate a warm process after rotation; it is never emitted.
    JSON.stringify(input.mcpServers ?? []),
  ].join("\n");
  let hash = 0x811c9dc5;
  for (let index = 0; index < material.length; index += 1) {
    hash ^= material.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

interface WarmEntry {
  readonly session: TessSubscriptionSession;
  readonly state: TessSubscriptionWarmState;
}

const make = Effect.fn("TessSubscriptionAdapter.make")(function* (driver: TessSubscriptionDriver) {
  const connectorService = yield* Effect.serviceOption(TessConnectorService.TessConnectorService);
  const warmRef = yield* Ref.make<ReadonlyMap<string, WarmEntry>>(new Map());
  const lock = yield* Semaphore.make(1);

  const describe: TessSubscriptionAdapter["Service"]["describe"] = (input) =>
    driver.describe({
      providerInstanceId: input.providerInstanceId.trim(),
      model: input.model.trim(),
    });

  const closeEntry = (entry: WarmEntry | undefined) =>
    entry === undefined ? Effect.void : entry.session.close.pipe(Effect.ignore({ log: true }));

  yield* Effect.addFinalizer(() =>
    Ref.get(warmRef).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach([...entries.values()], closeEntry, { discard: true }),
      ),
      Effect.flatMap(() => Ref.set(warmRef, new Map())),
    ),
  );

  const resolveMcpServers = Effect.fn("TessSubscriptionAdapter.resolveMcpServers")(function* (
    input: TessSubscriptionSessionRequest,
  ) {
    if (input.mcpServers !== undefined) return input.mcpServers;
    if (connectorService._tag === "None") return [];
    return yield* connectorService.value.exportMcpServers.pipe(
      Effect.mapError(
        (error) =>
          new TessSubscriptionError({
            code: "session_failed",
            detail: `Tess connectors could not be prepared: ${error.detail}`,
          }),
      ),
    );
  });

  const openInto = Effect.fn("TessSubscriptionAdapter.openInto")(function* (
    input: TessSubscriptionSessionRequest,
  ) {
    // The adapter owns the shape of what a CLI session is told, so a caller cannot hand the
    // agent a longer prompt than Tess's constitution and its own manifest.
    const session = yield* driver.openSession({
      ...input,
      mcpServers: input.mcpServers ?? [],
      systemPrompt: buildTessSubscriptionPrompt({
        systemPrompt: input.systemPrompt,
        tools: input.tools,
      }),
    });
    const state: TessSubscriptionWarmState = {
      sessionId: input.sessionId,
      providerInstanceId: input.providerInstanceId,
      model: input.model,
      warmedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      promptHash: "",
      turns: 0,
    };
    return { session, state } satisfies WarmEntry;
  });

  const prewarm: TessSubscriptionAdapter["Service"]["prewarm"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const mcpServers = yield* resolveMcpServers(input);
        const sessionInput = { ...input, mcpServers };
        const promptHash = tessSubscriptionPromptHash({
          systemPrompt: sessionInput.systemPrompt,
          tools: sessionInput.tools,
          mcpServers,
        });
        const current = (yield* Ref.get(warmRef)).get(input.sessionId);
        if (
          current !== undefined &&
          current.state.providerInstanceId === input.providerInstanceId &&
          current.state.model === input.model &&
          current.state.promptHash === promptHash
        ) {
          return current.state;
        }
        // Connector identity, scope, or credential rotation changes this hash, so the official CLI
        // process is reopened instead of silently keeping its old MCP environment.
        const opened = yield* openInto(sessionInput);
        const warmed: WarmEntry = { ...opened, state: { ...opened.state, promptHash } };
        yield* Ref.update(warmRef, (current) => new Map(current).set(input.sessionId, warmed));
        yield* closeEntry(current);
        return warmed.state;
      }),
    );

  const bumpTurns = (sessionId: string) =>
    Ref.update(warmRef, (current) => {
      const entry = current.get(sessionId);
      if (entry === undefined) return current;
      const next = new Map(current);
      next.set(sessionId, {
        session: entry.session,
        state: { ...entry.state, turns: entry.state.turns + 1 },
      });
      return next;
    });

  const streamTurn: TessSubscriptionAdapter["Service"]["streamTurn"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* prewarm(input);
        const entry = (yield* Ref.get(warmRef)).get(input.sessionId);
        if (entry === undefined) {
          return yield* new TessSubscriptionError({
            code: "session_failed",
            detail: "The warm subscription session disappeared before its turn started.",
          });
        }
        yield* bumpTurns(input.sessionId);
        return entry.session.stream({ text: input.text });
      }),
    );

  const closeSession: TessSubscriptionAdapter["Service"]["closeSession"] = (sessionId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = (yield* Ref.get(warmRef)).get(sessionId);
        if (current === undefined) return false;
        yield* Ref.update(warmRef, (entries) => {
          const next = new Map(entries);
          next.delete(sessionId);
          return next;
        });
        yield* closeEntry(current);
        return true;
      }),
    );

  const warmSessions: TessSubscriptionAdapter["Service"]["warmSessions"] = Effect.map(
    Ref.get(warmRef),
    (entries) => [...entries.values()].map((entry) => entry.state),
  );

  return TessSubscriptionAdapter.of({
    prewarm,
    streamTurn,
    closeSession,
    warmSessions,
    describe,
  });
});

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const isTessSubscriptionError = Schema.is(TessSubscriptionError);

/** The adapter over an injected driver: tests pass a fake, production the registry driver. */
export const layerWithDriver = (driver: TessSubscriptionDriver) =>
  Layer.effect(TessSubscriptionAdapter, make(driver));

/**
 * Production wiring: the driver reads T3's provider instance registry, so subscription turns run
 * through an instance the owner already connected and its own official CLI process.
 */
export const layerFromProviderInstanceRegistry = Layer.effect(
  TessSubscriptionAdapter,
  Effect.gen(function* () {
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const driver = createProviderRegistryDriver({
      resolveInstance: Effect.fn("TessSubscriptionAdapter.resolveInstance")(function* (
        instanceId: string,
      ) {
        const decoded = decodeProviderInstanceId(instanceId);
        if (Option.isNone(decoded)) return undefined;
        const instance = yield* registry.getInstance(decoded.value);
        if (instance === undefined) return undefined;
        const snapshot = yield* instance.snapshot.getSnapshot;
        return {
          instanceId: instance.instanceId,
          driverKind: instance.driverKind,
          enabled: instance.enabled,
          modelIds: snapshot?.models.map((model) => model.slug) ?? [],
          ...(instance.tess === undefined ? {} : { tess: instance.tess }),
        } satisfies TessSubscriptionInstanceSummary;
      }),
    });
    return yield* make(driver);
  }),
);

/**
 * The production driver: T3's provider instance registry decides which connected CLI serves Tess
 * and which of its models is on offer. Starting the CLI itself is the transport's job, so no code
 * path here ever reaches a vendor endpoint with a borrowed token.
 */
export const createProviderRegistryDriver = (input: {
  readonly resolveInstance: (
    instanceId: string,
  ) => Effect.Effect<TessSubscriptionInstanceSummary | undefined>;
  readonly transport?: TessSubscriptionCliTransport | undefined;
}): TessSubscriptionDriver => {
  const resolve = Effect.fn("TessSubscriptionAdapter.resolveInstance")(function* (request: {
    readonly providerInstanceId: string;
    readonly model: string;
  }) {
    const instanceId = request.providerInstanceId.trim();
    if (instanceId.length === 0) {
      return yield* new TessSubscriptionError({
        code: "not_configured",
        detail: "Subscription mode needs a connected provider instance in Tess settings.",
      });
    }
    const instance = yield* input.resolveInstance(instanceId);
    if (instance === undefined) {
      return yield* new TessSubscriptionError({
        code: "instance_unknown",
        detail: `No connected provider instance is named "${instanceId}".`,
      });
    }
    if (!instance.enabled) {
      return yield* new TessSubscriptionError({
        code: "instance_disabled",
        detail: `The provider instance "${instanceId}" is disabled.`,
      });
    }
    const model = request.model.trim();
    if (model.length > 0 && instance.modelIds.length > 0 && !instance.modelIds.includes(model)) {
      return yield* new TessSubscriptionError({
        code: "model_unavailable",
        detail: `"${model}" is not a model of the provider instance "${instanceId}".`,
      });
    }
    return instance;
  });

  const requireTransport = (instance: TessSubscriptionInstanceSummary) =>
    input.transport === undefined
      ? Effect.fail(
          new TessSubscriptionError({
            code: "transport_unavailable",
            detail: `No provider driver has registered a Tess CLI transport for "${instance.driverKind}".`,
          }),
        )
      : Effect.succeed(input.transport);

  return {
    describe: (request) =>
      resolve(request).pipe(
        Effect.flatMap((instance) => requireTransport(instance).pipe(Effect.as(instance))),
      ),
    openSession: Effect.fn("TessSubscriptionAdapter.openSession")(function* (
      request: TessSubscriptionSessionRequest,
    ) {
      const instance = yield* resolve(request);
      if (
        request.background === true &&
        instance.driverKind !== "codex" &&
        instance.driverKind !== "claudeAgent"
      ) {
        return yield* new TessSubscriptionError({
          code: "transport_unavailable",
          detail: "background_tools_unavailable",
        });
      }
      if (input.transport !== undefined) {
        return yield* input.transport.openSession({
          ...request,
          driverKind: instance.driverKind,
        });
      }
      if (instance.tess === undefined) {
        return yield* new TessSubscriptionError({
          code: "transport_unavailable",
          detail: `The provider "${instance.driverKind}" is not supported for Tess voice turns.`,
        });
      }
      const session = yield* instance.tess.openSession(request).pipe(
        Effect.mapError((cause) =>
          isTessSubscriptionError(cause)
            ? cause
            : new TessSubscriptionError({
                code: "session_failed",
                detail: `The ${instance.driverKind} provider could not start its Tess session.`,
                cause,
              }),
        ),
      );
      return {
        stream: ({ text }) =>
          session.stream({ text }).pipe(
            Stream.mapError((cause) =>
              isTessSubscriptionError(cause)
                ? cause
                : new TessSubscriptionError({
                    code: "session_failed",
                    detail: `The ${instance.driverKind} provider Tess session failed.`,
                    cause,
                  }),
            ),
          ),
        close: session.close.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("A provider Tess session did not close cleanly.", {
              cause,
              providerInstanceId: instance.instanceId,
            }),
          ),
        ),
      } satisfies TessSubscriptionSession;
    }),
  };
};

/**
 * Status for the settings screen: whether the configured instance is usable right now, and why
 * not when it is not.
 */
export function toSubscriptionStatus(input: {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly warmSessionCount: number;
  readonly described: TessSubscriptionInstanceSummary | undefined;
  readonly error: TessSubscriptionError | undefined;
}): TessRuntimeSubscriptionStatus {
  const configured = input.providerInstanceId.trim().length > 0;
  const detail =
    input.error !== undefined
      ? input.error.detail
      : !configured
        ? "Subscription mode needs a connected provider instance in Tess settings."
        : null;
  return {
    providerInstanceId: input.providerInstanceId,
    model: input.model,
    ready: configured && input.described !== undefined && input.error === undefined,
    detail,
    warmSessionCount: input.warmSessionCount,
  };
}
