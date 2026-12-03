import { EnvironmentTtsEvent, TTS_EVENTS_PATH } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { createTessSseParser } from "../tess/sse.ts";

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(EnvironmentTtsEvent));

type Fetch = typeof globalThis.fetch;

export interface TtsEventStream {
  readonly events: AsyncIterable<EnvironmentTtsEvent>;
  readonly abort: () => void;
}

const requestInitFor = (prepared: PreparedConnection): RequestInit => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) return { credentials: "include" };
  if (authorization._tag === "Bearer") {
    return {
      credentials: "same-origin",
      headers: { authorization: `Bearer ${authorization.token}` },
    };
  }
  throw new Error("TTS events need a bearer session.");
};

async function* emptyEvents(): AsyncGenerator<EnvironmentTtsEvent> {}

async function* readEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<EnvironmentTtsEvent> {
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
    if (!signal.aborted) throw cause;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/** Streams TTS voice-selection and direction-setting changes for settings/UI state. */
export const streamTtsEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TtsEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    response = await fetchFn(new URL(TTS_EVENTS_PATH, input.prepared.httpBaseUrl), {
      ...requestInitFor(input.prepared),
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyEvents(), abort: () => {} };
    throw cause;
  }
  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new Error(`TTS events answered ${response.status}.`);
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
