import { VOICE_PROFILE_EVENTS_PATH, VoiceProfileEvent } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { createTessSseParser } from "../tess/sse.ts";

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceProfileEvent));

type Fetch = typeof globalThis.fetch;

export interface VoiceProfileEventStream {
  readonly events: AsyncIterable<VoiceProfileEvent>;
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
  throw new Error("Voice-profile events need a bearer session.");
};

async function* emptyEvents(): AsyncGenerator<VoiceProfileEvent> {}

async function* readEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<VoiceProfileEvent> {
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

/** Streams the local voice-profile library snapshot and every later profile/clips mutation. */
export const streamVoiceProfileEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<VoiceProfileEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    response = await fetchFn(new URL(VOICE_PROFILE_EVENTS_PATH, input.prepared.httpBaseUrl), {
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
    throw new Error(`Voice-profile events answered ${response.status}.`);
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
