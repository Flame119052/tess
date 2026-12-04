import {
  TESS_WORKERS_EVENTS_PATH,
  TESS_WORKERS_REFRESH_PATH,
  TESS_WORKERS_STATE_PATH,
  TESS_WORKERS_STOP_PATH,
  TessWorkerEvent,
  type TessWorkerEvent as TessWorkerEventValue,
  type TessWorkerStopRequest,
  type TessWorkerStopResponse,
  type TessWorkersStateResponse,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { TessRuntimeClientError } from "./runtime.ts";
import { createTessSseParser } from "./sse.ts";

type Fetch = typeof globalThis.fetch;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessWorkerEvent));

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
    detail: "Tess worker routes need a bearer session or same-site cookie.",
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
      detail: "Could not reach Tess worker state.",
      cause,
    });
  }
  if (!response.ok) {
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess worker route answered ${response.status}.`,
      status: response.status,
    });
  }
  try {
    return (await response.json()) as unknown;
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "invalid_response",
      detail: "The Tess worker route sent invalid JSON.",
      status: response.status,
      cause,
    });
  }
};

export const getTessWorkersState = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessWorkersStateResponse> =>
  call(
    prepared,
    TESS_WORKERS_STATE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessWorkersStateResponse>;

export const refreshTessWorkers = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessWorkersStateResponse> =>
  call(
    prepared,
    TESS_WORKERS_REFRESH_PATH,
    { method: "POST" },
    fetchFn,
  ) as Promise<TessWorkersStateResponse>;

export const stopTessWorker = (
  prepared: PreparedConnection,
  request: TessWorkerStopRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessWorkerStopResponse> =>
  call(
    prepared,
    TESS_WORKERS_STOP_PATH,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    },
    fetchFn,
  ) as Promise<TessWorkerStopResponse>;

export interface TessWorkerEventStream {
  readonly events: AsyncIterable<TessWorkerEventValue>;
  readonly abort: () => void;
}

async function* emptyEvents(): AsyncGenerator<TessWorkerEventValue> {}

async function* readEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<TessWorkerEventValue> {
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
      detail: "The Tess worker event stream ended early.",
      cause,
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/** Streams worker transitions, spoken progress announcements, snapshots, and explicit worker errors. */
export const streamTessWorkerEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessWorkerEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_WORKERS_EVENTS_PATH), {
      ...requestInitFor(input.prepared),
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess worker event stream.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess worker event stream answered ${response.status}.`,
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
