import {
  TESS_ENTITY_PEER_MODEL_STREAM_PATH,
  TessPeerModelStreamEvent,
  type TessPeerModelStreamRequest,
  type TessRuntimeConfig,
  type TessTraceMessage,
} from "@t3tools/contracts";
import { decideTessModelPlacement } from "@t3tools/shared/tessModelPlacement";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import { signEntityPeerRequest } from "./entity/peerProof.ts";
import * as ServerConfig from "../config.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readLocalTessEntityState } from "./entityStateFile.ts";

export class TessModelClientError extends Schema.TaggedError<
  TessModelClientError,
  { readonly brand: unique symbol }
>()("TessModelClientError", {
  providerMode: Schema.Literals(["openai-compatible", "anthropic", "subscription-cli"]),
  detail: Schema.String,
  status: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type TessApiProviderMode = "openai-compatible" | "anthropic";

export interface TessModelToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export type TessModelStreamChunk =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
    }
  | { readonly type: "finish"; readonly finishReason: string | null };

export interface TessModelChatRequest {
  readonly providerMode: TessApiProviderMode;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly messages: ReadonlyArray<TessTraceMessage>;
  readonly tools: ReadonlyArray<TessModelToolSpec>;
  readonly maxTokens?: number;
  readonly systemPromptPrefix?: string;
  /** Peer inference endpoints set this so a forced-local execution cannot bounce back to another host. */
  readonly disableOffload?: boolean;
}

const SIMPLE_FAST_QUERY_PATTERN =
  /^(?:what(?:'s| is) the time|what time is it|what day is it|what(?:'s| is) today(?:'s)? date|hello|hi|hey|thanks|thank you|stop|never ?mind|list (?:my )?threads|what threads are running)\b/i;

export function selectModelForTurn(
  input: string,
  config: Pick<TessRuntimeConfig, "model" | "fastModel">,
) {
  const fastModel = config.fastModel.trim();
  const prompt = input.trim();
  if (fastModel && prompt.length <= 80 && SIMPLE_FAST_QUERY_PATTERN.test(prompt)) {
    return { model: fastModel, route: "fast-route" as const };
  }
  return { model: config.model.trim() || fastModel, route: "primary" as const };
}

export class TessModelClient extends Context.Service<
  TessModelClient,
  {
    readonly streamChat: (
      request: TessModelChatRequest,
    ) => Stream.Stream<TessModelStreamChunk, TessModelClientError>;
  }
>()("t3/tess/TessModelClient") {}

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 1024;

function resolveEndpoint(baseUrl: string, suffix: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(suffix)) return trimmed;
  return `${trimmed}${suffix}`;
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function splitSseDataLines(
  chunks: Stream.Stream<string, TessModelClientError>,
): Stream.Stream<{ readonly event?: string; readonly data: string }, TessModelClientError> {
  interface ParserState {
    readonly buffer: string;
    readonly currentEvent: string | undefined;
  }

  return chunks.pipe(
    Stream.concat(Stream.succeed("\n\n")),
    Stream.mapAccum(
      () => ({ buffer: "", currentEvent: undefined }) as ParserState,
      (state, chunk) => {
        const combined = state.buffer + chunk;
        const lines = combined.split(/\r?\n/);
        const trailing = lines.pop() ?? "";
        let currentEvent = state.currentEvent;
        const events: Array<{ readonly event?: string; readonly data: string }> = [];

        for (const line of lines) {
          if (line.length === 0) {
            currentEvent = undefined;
            continue;
          }
          if (line.startsWith(":")) continue;
          if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim() || undefined;
            continue;
          }
          if (line.startsWith("data:")) {
            const data = line.slice(5).trimStart();
            events.push(currentEvent === undefined ? { data } : { event: currentEvent, data });
          }
        }

        return [{ buffer: trailing, currentEvent }, events] as const;
      },
    ),
  );
}

export function supportsTessPromptCache(baseUrl: string, model: string): boolean {
  return (
    /^https:\/\/api\.openai\.com\/v1(?:\/chat\/completions)?\/*$/i.test(baseUrl.trim()) &&
    /^(?:gpt-(?:4o|4\.1|5|6)|o[134])(?:[.-]|$)/.test(model)
  );
}

function buildOpenAiRequest(request: TessModelChatRequest): HttpClientRequest.HttpClientRequest {
  const cacheSupported = supportsTessPromptCache(request.baseUrl, request.model);
  const prefix = cacheSupported ? request.systemPromptPrefix : undefined;
  const instructions =
    prefix && request.systemPrompt.startsWith(`${prefix}\n\n`)
      ? [prefix, request.systemPrompt.slice(prefix.length + 2)]
      : [request.systemPrompt];
  const messages: Array<Record<string, unknown>> = [
    ...instructions.map((content) => ({ role: "system", content })),
    ...request.messages.map((message) => {
      if (message.role === "user") {
        return { role: "user", content: message.content };
      }
      if (message.role === "tool") {
        return {
          role: "tool",
          tool_call_id: message.tool_call_id,
          content: message.content,
        };
      }
      return {
        role: "assistant",
        content: message.content || null,
        ...(message.tool_calls && message.tool_calls.length > 0
          ? { tool_calls: message.tool_calls }
          : {}),
      };
    }),
  ];

  const payload: Record<string, unknown> = {
    model: request.model,
    stream: true,
    messages,
    ...(request.maxTokens !== undefined
      ? { [cacheSupported ? "max_completion_tokens" : "max_tokens"]: request.maxTokens }
      : {}),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }
      : {}),
  };

  let req = HttpClientRequest.post(resolveEndpoint(request.baseUrl, "/chat/completions")).pipe(
    HttpClientRequest.setHeader("accept", "text/event-stream"),
    HttpClientRequest.bodyJsonUnsafe(payload),
  );
  if (request.apiKey.trim().length > 0) {
    req = HttpClientRequest.bearerToken(req, request.apiKey.trim());
  }
  return req;
}

function buildAnthropicRequest(request: TessModelChatRequest): HttpClientRequest.HttpClientRequest {
  const messages: Array<{ readonly role: "user" | "assistant"; readonly content: unknown }> = [];

  for (const message of request.messages) {
    if (message.role === "user") {
      messages.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (message.content) {
        blocks.push({ type: "text", text: message.content });
      }
      if (message.tool_calls) {
        for (const call of message.tool_calls) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input: parseJsonSafe(call.function.arguments) ?? {},
          });
        }
      }
      messages.push({
        role: "assistant",
        content: blocks.length > 0 ? blocks : message.content,
      });
      continue;
    }
    const toolResultBlock = {
      type: "tool_result",
      tool_use_id: message.tool_call_id,
      content: message.content,
      ...(message.is_error ? { is_error: true } : {}),
    };
    const previous = messages[messages.length - 1];
    if (previous && previous.role === "user" && Array.isArray(previous.content)) {
      previous.content.push(toolResultBlock);
    } else {
      messages.push({ role: "user", content: [toolResultBlock] });
    }
  }

  const payload: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    system: request.systemPrompt,
    messages,
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
        }
      : {}),
  };

  let req = HttpClientRequest.post(resolveEndpoint(request.baseUrl, "/messages")).pipe(
    HttpClientRequest.setHeader("accept", "text/event-stream"),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
    HttpClientRequest.bodyJsonUnsafe(payload),
  );
  if (request.apiKey.trim().length > 0) {
    req = HttpClientRequest.setHeader(req, "x-api-key", request.apiKey.trim());
  }
  return req;
}

function parseOpenAiSseEvents(
  sse: Stream.Stream<{ readonly event?: string; readonly data: string }, TessModelClientError>,
): Stream.Stream<TessModelStreamChunk, TessModelClientError> {
  return sse.pipe(
    Stream.map((frame): ReadonlyArray<TessModelStreamChunk> => {
      if (frame.data === "[DONE]") {
        return [{ type: "finish", finishReason: "stop" }];
      }
      const parsed = parseJsonSafe(frame.data);
      if (!parsed) return [];
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice =
        choices[0] !== null && typeof choices[0] === "object"
          ? (choices[0] as Record<string, unknown>)
          : null;
      if (!choice) return [];

      const out: TessModelStreamChunk[] = [];
      const delta =
        choice.delta !== null && typeof choice.delta === "object"
          ? (choice.delta as Record<string, unknown>)
          : null;

      if (delta) {
        const reasoning =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : undefined;
        if (reasoning) {
          out.push({ type: "reasoning_delta", text: reasoning });
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          out.push({ type: "text_delta", text: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const rawCall of delta.tool_calls) {
            if (rawCall === null || typeof rawCall !== "object") continue;
            const call = rawCall as Record<string, unknown>;
            const index = typeof call.index === "number" ? call.index : 0;
            const id = typeof call.id === "string" ? call.id : undefined;
            const fn =
              call.function !== null && typeof call.function === "object"
                ? (call.function as Record<string, unknown>)
                : null;
            const name = typeof fn?.name === "string" ? fn.name : undefined;
            const argumentsDelta = typeof fn?.arguments === "string" ? fn.arguments : undefined;
            out.push({
              type: "tool_call_delta",
              index,
              ...(id !== undefined ? { id } : {}),
              ...(name !== undefined ? { name } : {}),
              ...(argumentsDelta !== undefined ? { argumentsDelta } : {}),
            });
          }
        }
      }

      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        out.push({ type: "finish", finishReason: choice.finish_reason });
      }
      return out;
    }),
    Stream.flattenIterable,
  );
}

function parseAnthropicSseEvents(
  sse: Stream.Stream<{ readonly event?: string; readonly data: string }, TessModelClientError>,
): Stream.Stream<TessModelStreamChunk, TessModelClientError> {
  return sse.pipe(
    Stream.mapAccum(
      () => ({ toolIndexByBlock: new Map<number, number>(), nextToolIndex: 0 }),
      (state, frame) => {
        const parsed = parseJsonSafe(frame.data);
        if (!parsed) return [state, [] as ReadonlyArray<TessModelStreamChunk>] as const;
        const eventType = typeof parsed.type === "string" ? parsed.type : frame.event;
        const out: TessModelStreamChunk[] = [];
        let nextToolIndex = state.nextToolIndex;

        if (eventType === "content_block_start") {
          const blockIndex = typeof parsed.index === "number" ? parsed.index : 0;
          const block =
            parsed.content_block !== null && typeof parsed.content_block === "object"
              ? (parsed.content_block as Record<string, unknown>)
              : null;
          if (block?.type === "tool_use") {
            const toolIndex = nextToolIndex;
            nextToolIndex += 1;
            state.toolIndexByBlock.set(blockIndex, toolIndex);
            out.push({
              type: "tool_call_delta",
              index: toolIndex,
              ...(typeof block.id === "string" ? { id: block.id } : {}),
              ...(typeof block.name === "string" ? { name: block.name } : {}),
            });
          }
        } else if (eventType === "content_block_delta") {
          const blockIndex = typeof parsed.index === "number" ? parsed.index : 0;
          const delta =
            parsed.delta !== null && typeof parsed.delta === "object"
              ? (parsed.delta as Record<string, unknown>)
              : null;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
            out.push({ type: "text_delta", text: delta.text });
          } else if (
            delta?.type === "thinking_delta" &&
            typeof delta.thinking === "string" &&
            delta.thinking
          ) {
            out.push({ type: "reasoning_delta", text: delta.thinking });
          } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
            const toolIndex = state.toolIndexByBlock.get(blockIndex) ?? 0;
            out.push({
              type: "tool_call_delta",
              index: toolIndex,
              argumentsDelta: delta.partial_json,
            });
          }
        } else if (eventType === "message_delta") {
          const delta =
            parsed.delta !== null && typeof parsed.delta === "object"
              ? (parsed.delta as Record<string, unknown>)
              : null;
          if (typeof delta?.stop_reason === "string") {
            out.push({ type: "finish", finishReason: delta.stop_reason });
          }
        } else if (eventType === "message_stop") {
          out.push({ type: "finish", finishReason: "stop" });
        }

        return [{ toolIndexByBlock: state.toolIndexByBlock, nextToolIndex }, out] as const;
      },
    ),
  );
}

const encodePeerBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodePeerStreamEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TessPeerModelStreamEvent),
);

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* Effect.serviceOption(IdentityVerification.IdentityVerificationService);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);

  const streamDirect: TessModelClient["Service"]["streamChat"] = (request) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!request.baseUrl.trim()) {
          return yield* new TessModelClientError({
            providerMode: request.providerMode,
            detail: "Tess runtime baseUrl is not configured.",
          });
        }
        if (!request.model.trim()) {
          return yield* new TessModelClientError({
            providerMode: request.providerMode,
            detail: "Tess runtime model is not configured.",
          });
        }

        const httpRequest =
          request.providerMode === "anthropic"
            ? buildAnthropicRequest(request)
            : buildOpenAiRequest(request);

        const response = yield* http.execute(httpRequest).pipe(
          // Never follow redirects that could leak the API key to another origin.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(
            (cause) =>
              new TessModelClientError({
                providerMode: request.providerMode,
                detail: "Could not reach the configured Tess model endpoint.",
                cause,
              }),
          ),
        );

        if (response.status < 200 || response.status >= 300) {
          const errorText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
          const parsedError = parseJsonSafe(errorText);
          const nestedError =
            parsedError?.error !== null && typeof parsedError?.error === "object"
              ? (parsedError.error as Record<string, unknown>)
              : null;
          const apiMessage =
            typeof nestedError?.message === "string"
              ? nestedError.message.trim().slice(0, 240)
              : errorText.trim().slice(0, 240);
          return yield* new TessModelClientError({
            providerMode: request.providerMode,
            status: response.status,
            detail: apiMessage
              ? `Model API returned HTTP ${response.status}: ${apiMessage}`
              : `Model API returned HTTP ${response.status}.`,
          });
        }

        const textStream = response.stream.pipe(
          Stream.mapError(
            (cause) =>
              new TessModelClientError({
                providerMode: request.providerMode,
                detail: "Stream interrupted while reading model response.",
                cause,
              }),
          ),
          Stream.decodeText(),
        );
        const sse = splitSseDataLines(textStream);
        return request.providerMode === "anthropic"
          ? parseAnthropicSseEvents(sse)
          : parseOpenAiSseEvents(sse);
      }),
    );

  const streamRemotePeer = (request: TessModelChatRequest) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        if (settings._tag === "None") return streamDirect(request);
        const entityState = yield* readLocalTessEntityState(serverConfig.stateDir).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (entityState === null) return streamDirect(request);
        const effective = resolveTessEnvironmentSettings(settings.value);
        const decision = decideTessModelPlacement({
          placement: effective.tessModelPlacement,
          role: "mind",
          hosts: entityState.hosts,
          localHostId: entityState.localHostId,
        });
        if (decision.type === "local" || decision.host.environmentId === null) {
          return streamDirect(request);
        }

        if (peerLinksOption._tag === "None") return streamDirect(request);
        const peerLinks = peerLinksOption.value;
        const resolved = yield* peerLinks.resolve(decision.host.environmentId).pipe(Effect.option);
        if (resolved._tag === "None") {
          yield* Effect.logWarning("Tess mind offload fell back to local execution.", {
            hostId: decision.host.hostId,
            label: decision.host.label,
            reason: "peer link unavailable",
          });
          return streamDirect(request);
        }
        const peer = resolved.value;
        const payload: TessPeerModelStreamRequest = {
          systemPrompt: request.systemPrompt,
          messages: request.messages,
          tools: request.tools,
          model: request.model,
          ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        };
        if (identity._tag === "None" || environment._tag === "None") return streamDirect(request);
        const encoded = yield* encodePeerBody(payload).pipe(Effect.option);
        if (encoded._tag === "None") return streamDirect(request);
        const proof = yield* signEntityPeerRequest(
          TESS_ENTITY_PEER_MODEL_STREAM_PATH,
          decision.host.environmentId,
          encoded.value,
        ).pipe(
          Effect.provideService(IdentityVerification.IdentityVerificationService, identity.value),
          Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
          Effect.option,
        );
        if (proof._tag === "None") return streamDirect(request);
        const response = yield* http
          .execute(
            HttpClientRequest.post(
              `${peer.url.replace(/\/$/, "")}${TESS_ENTITY_PEER_MODEL_STREAM_PATH}`,
            ).pipe(
              HttpClientRequest.setHeaders({
                ...proof.value,
                accept: "text/event-stream",
                authorization: `Bearer ${peer.token}`,
              }),
              HttpClientRequest.setBody(HttpBody.text(encoded.value, "application/json")),
            ),
          )
          .pipe(Effect.timeout(10_000), Effect.option);
        if (response._tag === "None") {
          yield* Effect.logWarning("Tess mind offload fell back to local execution.", {
            hostId: decision.host.hostId,
            label: decision.host.label,
            reason: "peer stream connection timed out",
          });
          return streamDirect(request);
        }
        if (response.value.status === 401) {
          yield* peerLinks
            .requireRelink(decision.host.environmentId, {
              expectedLinkedAt: peer.link.linkedAt,
            })
            .pipe(Effect.ignore);
          yield* Effect.logWarning("Tess mind offload fell back to local execution.", {
            hostId: decision.host.hostId,
            label: decision.host.label,
            status: response.value.status,
          });
          return streamDirect(request);
        }
        if (response.value.status < 200 || response.value.status >= 300) {
          const errorText = yield* response.value.text.pipe(Effect.orElseSucceed(() => ""));
          if (response.value.status < 500) {
            yield* peerLinks
              .recordOutcome(
                decision.host.environmentId,
                { error: `model stream HTTP ${response.value.status}` },
                { expectedLinkedAt: peer.link.linkedAt },
              )
              .pipe(Effect.ignore);
          }
          yield* Effect.logWarning("Tess mind offload fell back to local execution.", {
            hostId: decision.host.hostId,
            label: decision.host.label,
            status: response.value.status,
            reason: errorText.slice(0, 240),
          });
          return streamDirect(request);
        }
        yield* peerLinks
          .recordOutcome(
            decision.host.environmentId,
            { error: null },
            { expectedLinkedAt: peer.link.linkedAt },
          )
          .pipe(Effect.ignore);
        yield* Effect.logInfo("Tess mind inference is running on an approved peer.", {
          hostId: decision.host.hostId,
          label: decision.host.label,
          model: request.model,
        });

        const textStream = response.value.stream.pipe(
          Stream.mapError(
            (cause) =>
              new TessModelClientError({
                providerMode: request.providerMode,
                detail: "Stream interrupted while reading peer model response.",
                cause,
              }),
          ),
          Stream.decodeText(),
        );
        let emittedChunk = false;
        return splitSseDataLines(textStream).pipe(
          Stream.filter((frame) => frame.data !== "[DONE]"),
          Stream.mapEffect((frame) =>
            decodePeerStreamEvent(frame.data).pipe(
              Effect.mapError(
                (cause) =>
                  new TessModelClientError({
                    providerMode: request.providerMode,
                    detail: "Peer model stream sent an invalid event.",
                    cause,
                  }),
              ),
            ),
          ),
          Stream.flatMap((event) =>
            event.type === "error"
              ? Stream.fail(
                  new TessModelClientError({
                    providerMode: request.providerMode,
                    detail: event.detail,
                  }),
                )
              : Stream.succeed(event),
          ),
          Stream.tap(() =>
            Effect.sync(() => {
              emittedChunk = true;
            }),
          ),
          // A peer that fails before its first token has not changed the user-visible answer yet,
          // so the active host can still run the same prompt locally. After tokens have started,
          // retrying locally would duplicate partial speech, so that failure must surface instead.
          Stream.catchIf(
            () => !emittedChunk,
            () => streamDirect(request),
          ),
        );
      }),
    );

  const streamChat: TessModelClient["Service"]["streamChat"] = (request) =>
    request.disableOffload === true ? streamDirect(request) : streamRemotePeer(request);

  return TessModelClient.of({ streamChat });
});

export const layer = Layer.effect(TessModelClient, make);
