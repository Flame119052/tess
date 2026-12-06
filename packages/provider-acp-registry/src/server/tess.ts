import type { ProviderInstanceId } from "@t3tools/contracts";
import {
  feedTessTextToolProtocol,
  flushTessTextToolProtocol,
  initialTessTextToolProtocolState,
  type ProviderTessCapability,
  type ProviderTessMcpServer,
  type ProviderTessModelStreamChunk,
  type ProviderTessSession,
  type TextProtocolState,
} from "@t3tools/provider-core/server/tess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";

import { makeAcpRegistryManagementRuntime } from "./probe.ts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const ACP_TESS_CLOSE_TIMEOUT = "5 seconds";

export class AcpTessError extends Schema.TaggedError<
  AcpTessError,
  { readonly brand: unique symbol }
>()("AcpTessError", {
  operation: Schema.Literals([
    "open_session",
    "start_turn",
    "read_turn",
    "close",
    "session_closed",
    "unsupported",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** The small piece of T3's official ACP session runtime a voice turn needs. */
export interface AcpTessRuntime {
  readonly start: AcpSessionRuntime.AcpSessionRuntime["Service"]["start"];
  readonly getEvents: AcpSessionRuntime.AcpSessionRuntime["Service"]["getEvents"];
  readonly drainEvents: AcpSessionRuntime.AcpSessionRuntime["Service"]["drainEvents"];
  readonly prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly closeSession: AcpSessionRuntime.AcpSessionRuntime["Service"]["closeSession"];
  readonly getConfigOptions: AcpSessionRuntime.AcpSessionRuntime["Service"]["getConfigOptions"];
  readonly setConfigOption: AcpSessionRuntime.AcpSessionRuntime["Service"]["setConfigOption"];
  readonly setSessionModel: AcpSessionRuntime.AcpSessionRuntime["Service"]["setSessionModel"];
  readonly handleRequestPermission: AcpSessionRuntime.AcpSessionRuntime["Service"]["handleRequestPermission"];
}

export interface AcpTessRuntimeClient {
  readonly runtime: AcpTessRuntime;
  readonly close: Effect.Effect<void>;
}

export type AcpTessRuntimeFactory = (input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
}) => Effect.Effect<AcpTessRuntimeClient, Error>;

export interface AcpTessCapabilityInput {
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly runtimeFactory: AcpTessRuntimeFactory;
  /** Resolves a connector launcher to the absolute executable ACP v2 requires. */
  readonly resolveMcpCommand: (command: string) => string | undefined | Promise<string | undefined>;
}

interface ActiveAcpTessTurn {
  readonly queue: Queue.Queue<ProviderTessModelStreamChunk, AcpTessError | Cause.Done>;
  parserState: TextProtocolState;
  completed: boolean;
}

const errorDetail = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const isUnsupportedPromptError = (cause: unknown): boolean =>
  isAcpRequestError(cause) && cause.code === -32601;

function asAcpTessError(
  operation:
    | "open_session"
    | "start_turn"
    | "read_turn"
    | "close"
    | "session_closed"
    | "unsupported",
  detail: string,
  cause?: unknown,
): AcpTessError {
  if (isUnsupportedPromptError(cause)) {
    return new AcpTessError({
      operation: "unsupported",
      detail: "This ACP provider does not support plain prompt turns for Tess.",
      cause,
    });
  }
  return new AcpTessError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** Starts T3's existing ACP runtime in a child scope whose lifetime is exactly one Tess session. */
export const makeAcpRegistryTessRuntimeFactory = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly parentScope: Scope.Scope;
  readonly catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"];
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
}): AcpTessRuntimeFactory =>
  Effect.fn("AcpTess.openRuntime")(function* ({ cwd, mcpServers }) {
    const sessionScope = yield* Scope.fork(input.parentScope);
    const open = Effect.gen(function* () {
      const runtime = yield* makeAcpRegistryManagementRuntime({
        instanceId: input.instanceId,
        settings: input.settings,
        cwd,
        environment: input.environment,
        mcpServers,
      });
      return {
        runtime,
        close: Scope.close(sessionScope, Exit.void),
      } satisfies AcpTessRuntimeClient;
    }).pipe(
      Scope.provide(sessionScope),
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, input.catalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
      Effect.provideService(SecureRandom.SecureRandom, input.random),
    );
    return yield* open.pipe(Effect.onError(() => Scope.close(sessionScope, Exit.void)));
  });

const acpMcpServers = Effect.fn("AcpTess.acpMcpServers")(function* (
  servers: ReadonlyArray<ProviderTessMcpServer>,
  resolveMcpCommand: AcpTessCapabilityInput["resolveMcpCommand"],
) {
  return yield* Effect.forEach(
    servers,
    (server) =>
      Effect.gen(function* () {
        if (server.transport === "http") {
          return {
            type: "http" as const,
            name: server.name,
            url: server.url,
            headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
          };
        }
        const command = yield* Effect.tryPromise({
          try: () => Promise.resolve(resolveMcpCommand(server.command)),
          catch: (cause) =>
            asAcpTessError(
              "open_session",
              `ACP could not resolve connector "${server.name}" command "${server.command}" to an absolute executable.`,
              cause,
            ),
        });
        if (command === undefined) {
          return yield* new AcpTessError({
            operation: "unsupported",
            detail: `ACP requires stdio MCP server commands to be absolute executables, and connector "${server.name}" command "${server.command}" was not found on PATH.`,
          });
        }
        return {
          name: server.name,
          command,
          args: [...server.args],
          env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
        };
      }),
    { concurrency: "unbounded" },
  );
});

const applyRequestedModel = Effect.fn("AcpTess.applyRequestedModel")(function* (input: {
  readonly runtime: AcpTessRuntime;
  readonly started: AcpSessionRuntime.AcpSessionRuntimeStartResult;
  readonly settings: AcpRegistrySettings;
  readonly model: string;
}) {
  const model = input.model.trim();
  if (model.length === 0 || model === "default") return;
  const modelOption = findModelConfigOption(yield* input.runtime.getConfigOptions);
  const isCustomModel = readCustomModelEntries(input.settings.customModels).some(
    (entry) => entry.slug === model,
  );
  const reject = (cause: unknown) =>
    asAcpTessError(
      "open_session",
      `The ACP provider did not accept the Tess model "${model}".`,
      cause,
    );
  if (modelOption !== undefined) {
    if (
      isCustomModel ||
      flattenSelectChoices(modelOption.options).some((choice) => choice.value === model)
    ) {
      yield* input.runtime
        .setConfigOption(modelOption.id, model, { allowUnlistedValue: isCustomModel })
        .pipe(Effect.mapError(reject));
    }
    return;
  }
  const modelState = input.started.sessionSetupResult.models;
  if (
    modelState != null &&
    modelState.currentModelId !== model &&
    (isCustomModel || modelState.availableModels.some((choice) => choice.modelId === model))
  ) {
    yield* input.runtime.setSessionModel(model).pipe(Effect.mapError(reject));
  }
});

const validateConnectorCapabilities = Effect.fn("AcpTess.validateConnectorCapabilities")(function* (
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  servers: ReadonlyArray<ProviderTessMcpServer>,
) {
  if (servers.length === 0) return;
  const capabilities = started.initializeResult.agentCapabilities?.mcpCapabilities;
  const protocolVersion = started.initializeResult.protocolVersion;
  for (const server of servers) {
    if (server.transport === "stdio") {
      // ACP v1's original MCP server shape was stdio. ACP v2 made stdio explicit;
      // an omitted v2 capability means unsupported rather than a cue to retry.
      if (protocolVersion >= 2 && capabilities?.stdio !== true) {
        return yield* new AcpTessError({
          operation: "unsupported",
          detail: `The ACP provider did not advertise stdio MCP support, so connector "${server.name}" cannot be attached. ACP v2 treats an omitted capability as unsupported.`,
        });
      }
    } else if (capabilities?.http !== true) {
      return yield* new AcpTessError({
        operation: "unsupported",
        detail: `The ACP provider did not advertise HTTP MCP support, so connector "${server.name}" cannot be attached.`,
      });
    }
  }
});

/** ACP-backed warm Tess session. It uses T3's normal ACP runtime, never a second agent protocol path. */
export const makeAcpRegistryTessCapability = (
  input: AcpTessCapabilityInput,
): ProviderTessCapability => {
  const openSession = Effect.fn("AcpTess.openSession")(function* (
    request: Parameters<ProviderTessCapability["openSession"]>[0],
  ) {
    const restrictedConnector = (request.mcpServers ?? []).find(
      (server) => server.enabledTools.length > 0,
    );
    if (restrictedConnector !== undefined) {
      return yield* new AcpTessError({
        operation: "unsupported",
        detail: `ACP does not officially support per-server MCP tool allowlists, so connector "${restrictedConnector.name}" cannot be attached without exceeding its Tess scope.`,
      });
    }
    const client = yield* input
      .runtimeFactory({
        sessionId: request.sessionId,
        cwd: input.cwd,
        mcpServers: yield* acpMcpServers(request.mcpServers ?? [], input.resolveMcpCommand),
      })
      .pipe(
        Effect.mapError((cause) =>
          asAcpTessError(
            "open_session",
            `The ACP provider could not start its Tess session: ${errorDetail(cause)}`,
            cause,
          ),
        ),
      );
    const runtime = client.runtime;
    const turnLock = yield* Semaphore.make(1);
    let activeTurn: ActiveAcpTessTurn | undefined;
    let sessionFailure: AcpTessError | undefined;
    let eventsFiber: Fiber.Fiber<void, never> | undefined;
    let closed = false;

    const failActiveTurn = Effect.fn("AcpTess.failActiveTurn")(function* (error: AcpTessError) {
      const turn = activeTurn;
      activeTurn = undefined;
      if (turn !== undefined && !turn.completed) {
        turn.completed = true;
        yield* Queue.fail(turn.queue, error);
      }
    });

    const emitProtocolText = Effect.fn("AcpTess.emitProtocolText")(function* (
      turn: ActiveAcpTessTurn,
      text: string,
    ) {
      const [nextState, chunks] = feedTessTextToolProtocol(turn.parserState, text);
      turn.parserState = nextState;
      yield* Effect.forEach(chunks, (chunk) => Queue.offer(turn.queue, chunk), {
        discard: true,
      });
    });

    const finishTurn = Effect.fn("AcpTess.finishTurn")(function* (
      turn: ActiveAcpTessTurn,
      finishReason: string | null,
    ) {
      if (turn.completed) return;
      for (const chunk of flushTessTextToolProtocol(turn.parserState)) {
        yield* Queue.offer(turn.queue, chunk);
      }
      yield* Queue.offer(turn.queue, { type: "finish", finishReason });
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.end(turn.queue);
    });

    const failTurn = Effect.fn("AcpTess.failTurn")(function* (
      turn: ActiveAcpTessTurn,
      error: AcpTessError,
    ) {
      if (turn.completed) return;
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.fail(turn.queue, error);
    });

    const routeEvent = Effect.fn("AcpTess.routeEvent")(function* (
      event: AcpSessionRuntime.AcpSessionRuntimeEvent,
    ) {
      if (event._tag === "ConnectionTerminated") {
        const error = asAcpTessError(
          "read_turn",
          `The ACP provider Tess session ended: ${event.error.message}`,
          event.error,
        );
        sessionFailure = error;
        yield* failActiveTurn(error);
        return;
      }
      if (event._tag === "EventStreamBarrier") {
        yield* Deferred.succeed(event.acknowledge, undefined);
        return;
      }
      const turn = activeTurn;
      if (turn === undefined || turn.completed) return;
      if (event._tag === "ContentDelta") {
        yield* emitProtocolText(turn, event.text);
      } else if (event._tag === "ThoughtDelta") {
        yield* Queue.offer(turn.queue, { type: "reasoning_delta", text: event.text });
      }
    });

    const closeEffect = Effect.fn("AcpTess.close")(function* () {
      if (closed) return;
      closed = true;
      const error = new AcpTessError({
        operation: "session_closed",
        detail: "The ACP provider Tess session was closed.",
      });
      yield* failActiveTurn(error);
      yield* runtime.closeSession().pipe(
        Effect.timeoutOrElse({
          duration: ACP_TESS_CLOSE_TIMEOUT,
          orElse: () => Effect.void,
        }),
        Effect.ignore,
      );
      yield* client.close.pipe(Effect.ignore);
      if (eventsFiber !== undefined) yield* Fiber.interrupt(eventsFiber);
    });
    const close: ProviderTessSession["close"] = closeEffect();

    yield* runtime.handleRequestPermission(() =>
      Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
    );
    const started = yield* runtime.start().pipe(
      Effect.mapError((cause) =>
        asAcpTessError(
          "open_session",
          `The ACP provider could not open its Tess session: ${errorDetail(cause)}`,
          cause,
        ),
      ),
      Effect.onError(() => client.close.pipe(Effect.ignore)),
    );
    yield* validateConnectorCapabilities(started, request.mcpServers ?? []).pipe(
      Effect.onError(() => client.close.pipe(Effect.ignore)),
    );
    yield* applyRequestedModel({
      runtime,
      started,
      settings: input.settings,
      model: request.model,
    }).pipe(Effect.onError(() => client.close.pipe(Effect.ignore)));

    eventsFiber = yield* runtime.getEvents().pipe(
      Stream.runForEach((event) => routeEvent(event)),
      Effect.forkDetach,
    );

    const stream: ProviderTessSession["stream"] = ({ text }) =>
      Stream.callback<ProviderTessModelStreamChunk, AcpTessError>((queue) =>
        Effect.gen(function* () {
          if (closed) {
            return yield* new AcpTessError({
              operation: "session_closed",
              detail: "The ACP provider Tess session is closed.",
            });
          }
          if (sessionFailure !== undefined) return yield* sessionFailure;
          yield* turnLock.takeScoped(1);
          const turn: ActiveAcpTessTurn = {
            queue,
            parserState: initialTessTextToolProtocolState,
            completed: false,
          };
          activeTurn = turn;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (activeTurn === turn) activeTurn = undefined;
              if (!turn.completed) {
                turn.completed = true;
                yield* runtime.cancel.pipe(Effect.ignore);
              }
            }),
          );
          yield* runtime.prompt({ prompt: [{ type: "text", text }] }).pipe(
            Effect.flatMap((response) =>
              runtime.drainEvents.pipe(
                Effect.andThen(() => {
                  if (response.error != null) {
                    return failTurn(
                      turn,
                      asAcpTessError(
                        "read_turn",
                        `The ACP provider reported an error during the Tess turn: ${response.error.message}`,
                        response.error,
                      ),
                    );
                  }
                  return finishTurn(turn, response.stopReason);
                }),
              ),
            ),
            Effect.catch((cause) =>
              failTurn(
                turn,
                asAcpTessError(
                  "read_turn",
                  `The ACP provider Tess turn failed: ${errorDetail(cause)}`,
                  cause,
                ),
              ),
            ),
            Effect.forkDetach,
          );
        }),
      );

    return { stream, close } satisfies ProviderTessSession;
  });

  return { openSession } satisfies ProviderTessCapability;
};
