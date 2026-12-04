import {
  DEFAULT_TESS_SESSION_ID,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_BRAIN_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
  TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
  TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
  TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
  TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
  TESS_RUNTIME_CONNECTORS_EVENTS_PATH,
  TESS_RUNTIME_CONNECTORS_PATH,
  TESS_RUNTIME_SESSION_EVENTS_PATH,
  TESS_RUNTIME_SESSION_MAINTAIN_PATH,
  TESS_RUNTIME_SESSION_RESPOND_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_ROLE_MODELS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TessConnectorEvent,
  TessRuntimeSessionEvent,
  TessRuntimeStreamEvent,
  type TessRuntimeAbortResponse,
  type TessConnectorScopeRequest,
  type TessConnectorRemoveRequest,
  type TessConnectorMutationResponse,
  type TessConnectorListResponse,
  type TessConnectorEnabledRequest,
  type TessConnectorAuthorizeRequest,
  type TessConnectorAddRequest,
  type TessRuntimeBrainCatalog,
  type TessRuntimeBrainSelection,
  type TessRuntimeConfirmRequest,
  type TessRuntimeConfirmResponse,
  type TessRuntimeResetRequest,
  type TessRuntimeResetResponse,
  type TessRuntimeTracesResponse,
  type TessRuntimeSessionMaintainRequest,
  type TessRuntimeSessionMaintainResponse,
  type TessRuntimeSessionRespondRequest,
  type TessRuntimeSessionRespondResponse,
  type TessRuntimeRoleModelOverrideRole,
  type TessRuntimeSetRoleModelRequest,
  type TessRuntimeStatus,
  type TessRuntimeTurnRequest,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { createTessSseParser } from "./sse.ts";

/**
 * A fast-runtime call that did not produce a turn. Callers treat every one of these as a reason to
 * fall back to the thread path, so they stay quiet rather than reaching the user.
 */
export class TessRuntimeClientError extends Schema.TaggedError<
  TessRuntimeClientError,
  { readonly brand: unique symbol }
>()("TessRuntimeClientError", {
  code: Schema.Literals([
    "unsupported_authorization",
    "unreachable",
    "rejected",
    "stream_unavailable",
    "invalid_response",
  ]),
  detail: Schema.String,
  status: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type TessRuntimeClientErrorCode = TessRuntimeClientError["code"];

const isTessRuntimeClientError = Schema.is(TessRuntimeClientError);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessRuntimeStreamEvent));
const decodeSessionEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessRuntimeSessionEvent),
);
const decodeConnectorEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessConnectorEvent));

type Fetch = typeof globalThis.fetch;

const urlFor = (prepared: PreparedConnection, path: string): string =>
  new URL(path, prepared.httpBaseUrl).toString();

/**
 * The runtime route authenticates the way the rest of `/api` does. A DPoP session would need a
 * signed URL, so it declines here and the caller keeps using its thread.
 */
const requestInitFor = (prepared: PreparedConnection): RequestInit => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) {
    // The desktop and local web clients sign in with a cookie on the same site.
    return { credentials: "include" };
  }
  if (authorization._tag === "Bearer") {
    return {
      credentials: "same-origin",
      headers: { authorization: `Bearer ${authorization.token}` },
    };
  }
  throw new TessRuntimeClientError({
    code: "unsupported_authorization",
    detail: "The Tess fast runtime needs a bearer session.",
  });
};

const call = async (
  prepared: PreparedConnection,
  path: string,
  init: RequestInit,
  fetchFn: Fetch,
): Promise<unknown> => {
  const requestInit = { ...requestInitFor(prepared), ...init };
  let response: Response;
  try {
    response = await fetchFn(urlFor(prepared, path), requestInit);
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail = `The Tess fast runtime answered ${response.status}.`;
    try {
      const body = JSON.parse(text) as { readonly detail?: unknown; readonly error?: unknown };
      if (typeof body.detail === "string" && body.detail.length > 0) detail = body.detail;
      else if (typeof body.error === "string" && body.error.length > 0) detail = body.error;
    } catch {
      // A proxy or server failure page is still just the rejected response above.
    }
    throw new TessRuntimeClientError({
      code: "rejected",
      detail,
      status: response.status,
    });
  }
  const text = await response.text();
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "invalid_response",
      detail: "The Tess fast runtime sent invalid JSON.",
      status: response.status,
      cause,
    });
  }
};

const postJson = (
  prepared: PreparedConnection,
  path: string,
  body: unknown,
  fetchFn: Fetch,
): Promise<unknown> =>
  call(
    prepared,
    path,
    {
      method: "POST",
      // Merged, not replaced: a POST still carries the session's authorization.
      headers: { ...requestInitFor(prepared).headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchFn,
  );

export const getTessRuntimeStatus = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeStatus> =>
  call(
    prepared,
    TESS_RUNTIME_STATUS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeStatus>;

/** Reads Tess's effective brain and every connected provider/model the brain picker may offer. */
export const getTessRuntimeBrain = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  call(
    prepared,
    TESS_RUNTIME_BRAIN_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Saves Tess's brain. Choosing an API-key mode again is the way back out of subscription mode. */
export const setTessRuntimeBrain = (
  prepared: PreparedConnection,
  selection: TessRuntimeBrainSelection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  postJson(
    prepared,
    TESS_RUNTIME_BRAIN_PATH,
    selection,
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Saves one non-brain role override, or clears it when `selection` is null. */
export const setTessRuntimeRoleModel = (
  prepared: PreparedConnection,
  request: TessRuntimeSetRoleModelRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  postJson(
    prepared,
    TESS_RUNTIME_ROLE_MODELS_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Reverse action for a role override: the role follows Tess's brain again. */
export const clearTessRuntimeRoleModel = (
  prepared: PreparedConnection,
  role: TessRuntimeRoleModelOverrideRole,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  setTessRuntimeRoleModel(prepared, { role, selection: null }, fetchFn);

export const confirmTessRuntimeAction = (
  prepared: PreparedConnection,
  request: TessRuntimeConfirmRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeConfirmResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONFIRM_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeConfirmResponse>;

export const abortTessRuntimeTurn = (
  prepared: PreparedConnection,
  sessionId: string = DEFAULT_TESS_SESSION_ID,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeAbortResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ABORT_PATH,
    { sessionId },
    fetchFn,
  ) as Promise<TessRuntimeAbortResponse>;

/** Reverse action for accumulated conversation context: clears one Tess session's history. */
export const resetTessRuntimeConversation = (
  prepared: PreparedConnection,
  request: TessRuntimeResetRequest = {},
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeResetResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_RESET_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeResetResponse>;

/** Reads recent turn traces for audit/debug UI. `limit` follows the server's 1–500 bound. */
export const listTessRuntimeTraces = (
  prepared: PreparedConnection,
  limit?: number,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeTracesResponse> =>
  call(
    prepared,
    limit === undefined
      ? TESS_RUNTIME_TRACES_PATH
      : `${TESS_RUNTIME_TRACES_PATH}?limit=${encodeURIComponent(String(limit))}`,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeTracesResponse>;

export interface TessRuntimeTurnStream {
  readonly events: AsyncIterable<TessRuntimeStreamEvent>;
  /** Barge-in: stops reading and asks the server to end the turn. */
  readonly abort: () => void;
}

async function* readEvents<Event>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  decode: (payload: string) => Option.Option<Event>,
): AsyncGenerator<Event> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createTessSseParser();
  // An abort must release the pending read, or the turn's generator would wait on a dead socket.
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      const payloads =
        value === undefined ? [] : parser.push(decoder.decode(value, { stream: true }));
      for (const payload of payloads) {
        const event = decode(payload);
        if (Option.isSome(event)) yield event.value;
      }
    }
    for (const payload of parser.flush()) {
      const event = decode(payload);
      if (Option.isSome(event)) yield event.value;
    }
  } catch (cause) {
    if (signal.aborted) return;
    throw new TessRuntimeClientError({
      code: "stream_unavailable",
      detail: "The Tess turn stream ended early.",
      cause,
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Starts one fast-runtime turn and hands back its events as they arrive: sentences for speech,
 * tool calls for the HUD, and the confirmation pause a destructive action needs.
 */
export const streamTessRuntimeTurn = async (input: {
  readonly prepared: PreparedConnection;
  readonly request: TessRuntimeTurnRequest;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeTurnStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_TURN_PATH), {
      ...requestInit,
      method: "POST",
      headers: { ...requestInit.headers, "content-type": "application/json" },
      body: JSON.stringify(input.request),
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }

  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

async function* emptyEvents(): AsyncGenerator<TessRuntimeStreamEvent> {}

/**
 * "keep this session open" and "you can wrap up when idle": the owner pinning a session, or
 * releasing it back to the fifteen-minute idle window.
 */
export const maintainTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessRuntimeSessionMaintainRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeSessionMaintainResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_MAINTAIN_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeSessionMaintainResponse>;

/**
 * Answers the end-of-session prompt. The voice client may post the decision outright or the words
 * it heard; the server reads a spoken answer with the same interpreter this package exports.
 */
export const respondToTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessRuntimeSessionRespondRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeSessionRespondResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_RESPOND_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeSessionRespondResponse>;

/** Lists Tess-owned MCP connectors and the small catalog of supported first-time setup recipes. */
export const listTessRuntimeConnectors = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorListResponse> =>
  call(
    prepared,
    TESS_RUNTIME_CONNECTORS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessConnectorListResponse>;

/** Adds a connector from the catalog or a custom stdio/HTTP MCP server definition. */
export const addTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorAddRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTORS_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Stores connector credentials as T3 secret values; secret material is never put in prompts. */
export const authorizeTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorAuthorizeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Narrows or widens what a connector may expose; filesystem roots are part of that scope. */
export const updateTessRuntimeConnectorScope = (
  prepared: PreparedConnection,
  request: TessConnectorScopeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Temporarily detaches a connector without deleting its credentials or scope. */
export const setTessRuntimeConnectorEnabled = (
  prepared: PreparedConnection,
  request: TessConnectorEnabledRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Reverse action for adding a connector: removes its configuration and stored credential reference. */
export const removeTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorRemoveRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

export interface TessRuntimeConnectorEventStream {
  readonly events: AsyncIterable<TessConnectorEvent>;
  readonly abort: () => void;
}

/** Connector lifecycle events for a management UI: added, updated, and removed. */
export const streamTessRuntimeConnectorEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeConnectorEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_CONNECTORS_EVENTS_PATH), {
      ...requestInitFor(input.prepared),
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      throw new TessRuntimeClientError({
        code: "rejected",
        detail: `The Tess fast runtime answered ${response.status}.`,
        status: response.status,
      });
    }
    return {
      events: (async function* () {
        yield* readEvents(response.body!, controller.signal, decodeConnectorEvent);
      })(),
      abort: () => controller.abort(),
    };
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (isTessRuntimeClientError(cause)) throw cause;
    if (controller.signal.aborted) return { events: emptyConnectorEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
};

async function* emptyConnectorEvents(): AsyncGenerator<TessConnectorEvent> {}

export interface TessRuntimeSessionEventStream {
  readonly events: AsyncIterable<TessRuntimeSessionEvent>;
  readonly abort: () => void;
}

/**
 * Holds the session lifecycle open between turns: the end-of-session prompt arrives here while the
 * owner is idle, and the close follows if the grace window passes with no answer.
 */
export const streamTessRuntimeSessionEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeSessionEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_SESSION_EVENTS_PATH), {
      ...requestInit,
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptySessionEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }

  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeSessionEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

async function* emptySessionEvents(): AsyncGenerator<TessRuntimeSessionEvent> {}
