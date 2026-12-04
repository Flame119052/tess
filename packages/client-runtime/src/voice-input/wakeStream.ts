import { WakeWordStreamEvent, type WakeBackend, type WakeModelState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(WakeWordStreamEvent));
const MAX_BUFFERED_WAKE_BYTES = 1024 * 1024;

export function openWakeWordStream(input: {
  readonly url: string;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly onReady: (state: {
    readonly activeBackend: WakeBackend;
    readonly modelState: WakeModelState;
  }) => void;
  readonly onWake: (event: { readonly score: number; readonly frameIndex: number }) => void;
  readonly onScore?: (event: {
    readonly score: number;
    readonly threshold: number;
    readonly frameIndex: number;
    readonly detected: boolean;
  }) => void;
  readonly onError: (error: Error) => void;
  readonly createSocket?: (url: string) => WebSocket;
}) {
  input.signal.throwIfAborted();
  const socket = (input.createSocket ?? ((url) => new WebSocket(url)))(input.url);
  let ready = false;
  let closed = false;
  const close = (error?: Error, notify = true) => {
    if (closed) return;
    closed = true;
    input.signal.removeEventListener("abort", abort);
    socket.close();
    if (error && notify) input.onError(error);
  };
  const abort = () => close(undefined, false);
  socket.addEventListener("open", () => {
    if (!input.canSend()) return close(new Error("Voice consent was revoked."));
    socket.send(JSON.stringify({ type: "start" }));
  });
  socket.addEventListener("message", (event) => {
    if (closed || typeof event.data !== "string") return;
    try {
      const message = decodeEvent(event.data);
      switch (message.type) {
        case "ready":
          ready = true;
          input.onReady({ activeBackend: message.activeBackend, modelState: message.modelState });
          break;
        case "score":
          input.onScore?.({
            score: message.score,
            threshold: message.threshold,
            frameIndex: message.frameIndex,
            detected: message.detected,
          });
          break;
        case "wake":
          input.onWake({ score: message.score, frameIndex: message.frameIndex });
          break;
        case "error":
          close(new Error(message.message));
          break;
        case "finished":
          close();
          break;
      }
    } catch (error) {
      close(error instanceof Error ? error : new Error("Invalid wake stream response."));
    }
  });
  socket.addEventListener("close", (event) => {
    close(event.code === 1000 ? undefined : new Error("Wake detection disconnected."));
  });
  socket.addEventListener("error", () => close(new Error("Could not connect to wake detection.")));
  input.signal.addEventListener("abort", abort, { once: true });
  return {
    feed: (pcm: Float32Array) => {
      if (!ready || closed) return;
      if (!input.canSend()) return close(new Error("Voice consent was revoked."));
      if (socket.bufferedAmount > MAX_BUFFERED_WAKE_BYTES) {
        close(new Error("Wake detection fell behind the microphone stream."));
        return;
      }
      const bytes = new Uint8Array(pcm.byteLength);
      bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      socket.send(bytes);
    },
    close: () => close(),
  };
}
