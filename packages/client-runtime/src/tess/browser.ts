import {
  TESS_BROWSER_CLOSE_PATH,
  TESS_BROWSER_COMMAND_PATH,
  TESS_BROWSER_EVENTS_PATH,
  TESS_BROWSER_STATE_PATH,
  TESS_EXCALIDRAW_CLOSE_PATH,
  TESS_EXCALIDRAW_COMMAND_PATH,
  TESS_EXCALIDRAW_STATE_PATH,
  TessBrowserEvent,
  type TessBrowserCommandRequest,
  type TessBrowserCommandResponse,
  type TessBrowserEvent as TessBrowserEventValue,
  type TessBrowserState,
  type TessExcalidrawCommandRequest,
  type TessExcalidrawState,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { TessRuntimeClientError } from "./runtime.ts";
import { createTessSseParser } from "./sse.ts";

type Fetch = typeof globalThis.fetch;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessBrowserEvent));

const urlFor = (prepared: PreparedConnection, path: string): string =>
  new URL(path, prepared.httpBaseUrl).toString();

const requestInitFor = (prepared: PreparedConnection): RequestInit => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) return { credentials: "include" };
  if (authorization._tag === "Bearer") {
    return {
      credentials: "same-origin",
      headers: { authorization: `Bearer ${authorization.token}` },
    };
  }
  throw new TessRuntimeClientError({
    code: "unsupported_authorization",
    detail: "Tess browser routes need a bearer session or same-site cookie.",
  });
};

const call = async (
  prepared: PreparedConnection,
  path: string,
  init: RequestInit,
  fetchFn: Fetch,
): Promise<unknown> => {
  const base = requestInitFor(prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(prepared, path), {
      ...base,
      ...init,
      headers: { ...base.headers, ...init.headers },
    });
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach Tess browser state.",
      cause,
    });
  }
  if (!response.ok) {
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess browser route answered ${response.status}.`,
      status: response.status,
    });
  }
  try {
    return (await response.json()) as unknown;
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "invalid_response",
      detail: "The Tess browser route sent invalid JSON.",
      status: response.status,
      cause,
    });
  }
};

const post = (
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchFn,
  );

export const getTessBrowserState = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessBrowserState> =>
  call(prepared, TESS_BROWSER_STATE_PATH, { method: "GET" }, fetchFn) as Promise<TessBrowserState>;

export const getTessExcalidrawState = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessExcalidrawState> =>
  call(
    prepared,
    TESS_EXCALIDRAW_STATE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessExcalidrawState>;

export const runTessBrowserCommand = (
  prepared: PreparedConnection,
  command: TessBrowserCommandRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessBrowserCommandResponse> =>
  post(
    prepared,
    TESS_BROWSER_COMMAND_PATH,
    command,
    fetchFn,
  ) as Promise<TessBrowserCommandResponse>;

export const runTessExcalidrawCommand = (
  prepared: PreparedConnection,
  command: TessExcalidrawCommandRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessBrowserCommandResponse> =>
  post(
    prepared,
    TESS_EXCALIDRAW_COMMAND_PATH,
    command,
    fetchFn,
  ) as Promise<TessBrowserCommandResponse>;

export const closeTessBrowser = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly closed: boolean }> =>
  post(prepared, TESS_BROWSER_CLOSE_PATH, {}, fetchFn) as Promise<{ readonly closed: boolean }>;

export const closeTessExcalidraw = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly closed: boolean }> =>
  post(prepared, TESS_EXCALIDRAW_CLOSE_PATH, {}, fetchFn) as Promise<{ readonly closed: boolean }>;

export interface TessBrowserEventStream {
  readonly events: AsyncIterable<TessBrowserEventValue>;
  readonly abort: () => void;
}

async function* emptyEvents(): AsyncGenerator<TessBrowserEventValue> {}

async function* readEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<TessBrowserEventValue> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createTessSseParser();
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
        const event = decodeEvent(payload);
        if (Option.isSome(event)) yield event.value;
      }
    }
    for (const payload of parser.flush()) {
      const event = decodeEvent(payload);
      if (Option.isSome(event)) yield event.value;
    }
  } catch (cause) {
    if (signal.aborted) return;
    throw new TessRuntimeClientError({
      code: "stream_unavailable",
      detail: "The Tess browser event stream ended early.",
      cause,
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export const streamTessBrowserEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessBrowserEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_BROWSER_EVENTS_PATH), {
      ...requestInitFor(input.prepared),
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess browser event stream.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess browser event stream answered ${response.status}.`,
      status: response.status,
    });
  }

  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};
