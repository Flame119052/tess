import {
  detectEnvironmentSpeechVad,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, type WakeWordSensitivity } from "@t3tools/contracts";
import { matchWakeWord, TESS_WAKE_WORD_HINTS, type WakeWordMatch } from "@t3tools/shared/wakeWord";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { requestMicrophone } from "./requestMicrophone";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

const SAMPLE_RATE = 16_000;
const SPEECH_START_LEVEL = 0.08;
const SILENCE_HOLD_MS = 650;
const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 5;
const MIN_UTTERANCE_SAMPLES = SAMPLE_RATE * 0.35;
const PREROLL_CHUNKS = 2;

export type WakeWordListenerHandle = {
  readonly stop: () => void;
};

/** Low-CPU wake-word loop: RMS gate -> Silero VAD -> Parakeet ASR -> wake-word matcher. */
export async function startWakeWordListener(input: {
  readonly prepared: PreparedConnection;
  readonly getSensitivity: () => WakeWordSensitivity;
  readonly getLanguage: () => string;
  readonly isPaused: () => boolean;
  readonly onLevel: (level: number) => void;
  readonly onWake: (match: Extract<WakeWordMatch, { readonly matched: true }>) => void;
  readonly onError: (message: string) => void;
}): Promise<WakeWordListenerHandle> {
  const controller = new AbortController();
  const signal = controller.signal;

  const microphoneId = await chooseRecordingMicrophone();
  const stream = await requestMicrophone(microphoneId, signal);
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
    throw new Error("Wake word listener cancelled.");
  }

  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  const preRoll: Float32Array[] = [];
  let utteranceChunks: Float32Array[] = [];
  let utteranceSamples = 0;
  let speaking = false;
  let silenceSince = 0;
  let evaluating = false;

  const evaluateUtterance = async (pcm: Float32Array) => {
    if (signal.aborted || input.isPaused() || evaluating) return;
    evaluating = true;
    try {
      const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      const vad = await runEnvironmentSpeech(
        detectEnvironmentSpeechVad(input.prepared, bytes, () => !signal.aborted),
        { signal },
      );
      if (!vad.hasSpeech || signal.aborted || input.isPaused()) return;

      const transcription = await runEnvironmentSpeech(
        transcribeEnvironmentPcm(
          input.prepared,
          bytes,
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: input.getLanguage(),
            speechHints: [...TESS_WAKE_WORD_HINTS],
            speechSilenceFiltering: true,
          },
          () => !signal.aborted,
        ),
        { signal },
      );
      if (signal.aborted || input.isPaused()) return;
      const match = matchWakeWord(transcription.text, { sensitivity: input.getSensitivity() });
      if (match.matched) {
        input.onWake(match);
      }
    } catch {
      // Transient network/busy errors during standby silently resume listening.
    } finally {
      evaluating = false;
    }
  };

  const flushUtterance = () => {
    if (utteranceSamples < MIN_UTTERANCE_SAMPLES) {
      utteranceChunks = [];
      utteranceSamples = 0;
      speaking = false;
      return;
    }
    const merged = new Float32Array(utteranceSamples);
    let offset = 0;
    for (const chunk of utteranceChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    utteranceChunks = [];
    utteranceSamples = 0;
    speaking = false;
    void evaluateUtterance(merged);
  };

  node.port.onmessage = ({
    data,
  }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "limit">) => {
    if (signal.aborted) return;
    if (typeof data === "number") {
      input.onLevel(input.isPaused() ? 0 : data);
      if (input.isPaused()) {
        speaking = false;
        utteranceChunks = [];
        utteranceSamples = 0;
        return;
      }
      const now = Date.now();
      if (data >= SPEECH_START_LEVEL) {
        if (!speaking) {
          speaking = true;
          utteranceChunks = [...preRoll];
          utteranceSamples = preRoll.reduce((sum, c) => sum + c.length, 0);
        }
        silenceSince = 0;
      } else if (speaking) {
        if (silenceSince === 0) silenceSince = now;
        else if (now - silenceSince >= SILENCE_HOLD_MS) {
          flushUtterance();
        }
      }
      return;
    }
    if (data instanceof Float32Array) {
      if (input.isPaused()) return;
      if (speaking) {
        utteranceChunks.push(data);
        utteranceSamples += data.length;
        if (utteranceSamples >= MAX_UTTERANCE_SAMPLES) {
          flushUtterance();
        }
      } else {
        preRoll.push(data);
        if (preRoll.length > PREROLL_CHUNKS) preRoll.shift();
      }
    }
  };

  node.onprocessorerror = () => {
    input.onError(m(msg("Wake word microphone listener failed.")));
  };

  context.createMediaStreamSource(stream).connect(node);
  node.connect(context.destination);
  await context.resume();
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  return {
    stop: () => {
      controller.abort();
      node.disconnect();
      node.port.close();
      stream.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
      input.onLevel(0);
    },
  };
}
