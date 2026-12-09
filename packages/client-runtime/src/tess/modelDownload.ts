// @effect-diagnostics globalTimers:skip-file -- framework-neutral promise controller owns reconnect timers outside Effect.
import {
  TessModelDownloadControlRequest,
  TessModelDownloadEvent,
  TessModelDownloadListResponse,
  TessModelDownloadPreflight,
  TessModelDownloadResponse,
  TESS_MODEL_DOWNLOADS_PATH,
  TESS_MODEL_DOWNLOAD_CONTROL_PATH,
  TESS_MODEL_DOWNLOAD_EVENTS_PATH,
  TESS_MODEL_DOWNLOAD_PREFLIGHT_PATH,
  type TessModelDownloadStatus,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { createTessSseParser } from "./sse.ts";

export class TessModelDownloadClientError extends Schema.TaggedError<
  TessModelDownloadClientError,
  { readonly brand: unique symbol }
>()("TessModelDownloadClientError", {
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

type Fetch = typeof globalThis.fetch;

const decodePreflight = Schema.decodeUnknownSync(TessModelDownloadPreflight);
const decodeList = Schema.decodeUnknownSync(TessModelDownloadListResponse);
const decodeDownloadResponse = Schema.decodeUnknownSync(TessModelDownloadResponse);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessModelDownloadEvent));
const encodeControl = Schema.encodeSync(TessModelDownloadControlRequest);

const urlFor = (prepared: PreparedConnection, path: string) =>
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
  throw new TessModelDownloadClientError({
    code: "unsupported_authorization",
    detail: "Model downloads need a browser or bearer session.",
  });
};

const call = async (
  prepared: PreparedConnection,
  path: string,
  init: RequestInit,
  fetchFn: Fetch,
): Promise<unknown> => {
  let response: Response;
  const base = requestInitFor(prepared);
  try {
    response = await fetchFn(urlFor(prepared, path), {
      ...base,
      ...init,
      headers: { ...base.headers, ...init.headers },
    });
  } catch (cause) {
    throw new TessModelDownloadClientError({
      code: "unreachable",
      detail: "Could not reach the model download service.",
      cause,
    });
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail = `The model download service answered ${response.status}.`;
    try {
      const body = JSON.parse(text) as { readonly error?: unknown };
      if (typeof body.error === "string" && body.error.length > 0) detail = body.error;
    } catch {
      // Keep the HTTP status when the body is not the service's JSON error.
    }
    throw new TessModelDownloadClientError({ code: "rejected", detail, status: response.status });
  }
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new TessModelDownloadClientError({
      code: "invalid_response",
      detail: "The model download service sent invalid JSON.",
      status: response.status,
      cause,
    });
  }
};

const decodeResponse = <A>(decode: (input: unknown) => A, value: unknown): A => {
  try {
    return decode(value);
  } catch (cause) {
    throw new TessModelDownloadClientError({
      code: "invalid_response",
      detail: "The model download service sent a response that did not match its contract.",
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchFn,
  );

export const preflightTessModelDownload = (
  prepared: PreparedConnection,
  modelId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessModelDownloadPreflight> =>
  call(
    prepared,
    TESS_MODEL_DOWNLOAD_PREFLIGHT_PATH,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modelId }),
    },
    fetchFn,
  ).then((body) => decodeResponse(decodePreflight, body));

export interface TessModelDownloadController {
  readonly getStatus: () => TessModelDownloadStatus | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly preflight: () => Promise<TessModelDownloadPreflight>;
  readonly start: () => Promise<TessModelDownloadStatus>;
  readonly retry: () => Promise<TessModelDownloadStatus>;
  readonly cancel: () => Promise<TessModelDownloadStatus>;
  readonly close: () => void;
}

export const createTessModelDownloadController = (input: {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
  readonly fetch?: Fetch;
}): TessModelDownloadController => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  let status: TessModelDownloadStatus | null = null;
  let abort: AbortController | null = null;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const publish = (next: TessModelDownloadStatus) => {
    if (next.modelId !== input.modelId) return;
    status = next;
    for (const listener of listeners) listener();
  };

  const refresh = async (signal: AbortSignal) => {
    const body = await call(
      input.prepared,
      TESS_MODEL_DOWNLOADS_PATH,
      { method: "GET", signal },
      fetchFn,
    );
    const list = decodeResponse(decodeList, body);
    const current = list.downloads.find((download) => download.modelId === input.modelId);
    if (!signal.aborted && current !== undefined) publish(current);
  };

  const streamEvents = async (signal: AbortSignal) => {
    let response: Response;
    try {
      response = await fetchFn(urlFor(input.prepared, TESS_MODEL_DOWNLOAD_EVENTS_PATH), {
        ...requestInitFor(input.prepared),
        method: "GET",
        signal,
      });
    } catch (cause) {
      if (signal.aborted) return;
      throw new TessModelDownloadClientError({
        code: "unreachable",
        detail: "Could not reach the model download progress stream.",
        cause,
      });
    }
    if (!response.ok || response.body === null) {
      throw new TessModelDownloadClientError({
        code: "stream_unavailable",
        detail: "The model download progress stream is unavailable.",
        status: response.status,
      });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createTessSseParser();
    const onAbort = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) return;
        const { done, value } = await reader.read();
        if (done) return;
        const payloads =
          value === undefined ? [] : parser.push(decoder.decode(value, { stream: true }));
        for (const payload of payloads) {
          const event = decodeEvent(payload);
          if (Option.isSome(event)) publish(event.value.download);
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  };

  const connect = () => {
    if (abort !== null) return;
    const controller = new AbortController();
    abort = controller;
    const { signal } = controller;
    void (async () => {
      await refresh(signal).catch(() => undefined);
      if (signal.aborted) return;
      await streamEvents(signal).catch(() => undefined);
      if (signal.aborted) return;
      reconnect = setTimeout(() => {
        if (abort === controller) {
          abort = null;
          connect();
        }
      }, 3_000);
    })();
  };

  const postControl = async (action: "cancel" | "retry") => {
    const body = await postJson(
      input.prepared,
      TESS_MODEL_DOWNLOAD_CONTROL_PATH,
      encodeControl({ modelId: input.modelId, action }),
      fetchFn,
    );
    const response = decodeResponse(decodeDownloadResponse, body);
    publish(response.download);
    return response.download;
  };

  return {
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener);
      connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearTimeout(reconnect);
          abort?.abort();
          abort = null;
        }
      };
    },
    preflight: () => preflightTessModelDownload(input.prepared, input.modelId, fetchFn),
    start: async () => {
      const body = await postJson(
        input.prepared,
        TESS_MODEL_DOWNLOADS_PATH,
        { modelId: input.modelId },
        fetchFn,
      );
      const response = decodeResponse(decodeDownloadResponse, body);
      publish(response.download);
      return response.download;
    },
    retry: () => postControl("retry"),
    cancel: () => postControl("cancel"),
    close: () => {
      clearTimeout(reconnect);
      abort?.abort();
      abort = null;
    },
  };
};
