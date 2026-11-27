import {
  detectEnvironmentSpeechVad,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { SpeechTranscriptionOptions, WakeWordSensitivity } from "@t3tools/contracts";
import { matchWakeWord, type WakeWordMatch } from "@t3tools/shared/wakeWord";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { requestMicrophone } from "./requestMicrophone";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

const SAMPLE_RATE = 16_000;
const SILENCE_HOLD_MS = 650;
const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 5;
const MIN_UTTERANCE_SAMPLES = SAMPLE_RATE * 0.35;
// The worklet posts half-second chunks, so two chunks keep the "T" that opened the gate.
const PREROLL_CHUNKS = 2;

export type Utterance = { readonly pcm: Float32Array; readonly peakLevel: number };

export type UtteranceCaptureHandle = { readonly stop: () => void };

/** Opens the microphone and emits each spoken segment the level gate brackets. */
export async function startUtteranceCapture(input: {
  readonly getGate: () => number;
  readonly isPaused: () => boolean;
  readonly onLevel: (level: number) => void;
  readonly onUtterance: (utterance: Utterance) => void;
  readonly onError: (message: string) => void;
}): Promise<UtteranceCaptureHandle> {
  const controller = new AbortController();
  const signal = controller.signal;

  const microphoneId = await chooseRecordingMicrophone();
  const stream = await requestMicrophone(microphoneId, signal);
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);

  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  const preRoll: Float32Array[] = [];
  let utteranceChunks: Float32Array[] = [];
  let utteranceSamples = 0;
  let speaking = false;
  let silenceSince = 0;
  let peakLevel = 0;

  const reset = () => {
    utteranceChunks = [];
    utteranceSamples = 0;
    speaking = false;
    peakLevel = 0;
  };

  const flushUtterance = () => {
    if (utteranceSamples < MIN_UTTERANCE_SAMPLES) {
      reset();
      return;
    }
    const pcm = new Float32Array(utteranceSamples);
    let offset = 0;
    for (const chunk of utteranceChunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    const utterance = { pcm, peakLevel };
    reset();
    input.onUtterance(utterance);
  };

  node.port.onmessage = ({
    data,
  }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "limit">) => {
    if (signal.aborted) return;
    if (typeof data === "number") {
      const paused = input.isPaused();
      input.onLevel(paused ? 0 : data);
      if (paused) {
        reset();
        return;
      }
      if (data >= input.getGate()) {
        if (!speaking) {
          speaking = true;
          utteranceChunks = [...preRoll];
          utteranceSamples = preRoll.reduce((sum, chunk) => sum + chunk.length, 0);
        }
        peakLevel = Math.max(peakLevel, data);
        silenceSince = 0;
      } else if (speaking) {
        const now = Date.now();
        if (silenceSince === 0) silenceSince = now;
        else if (now - silenceSince >= SILENCE_HOLD_MS) flushUtterance();
      }
      return;
    }
    if (data instanceof Float32Array) {
      if (input.isPaused()) return;
      if (speaking) {
        utteranceChunks.push(data);
        utteranceSamples += data.length;
        if (utteranceSamples >= MAX_UTTERANCE_SAMPLES) flushUtterance();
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

/** Runs one captured segment through Silero VAD and Parakeet; null when it held no speech. */
export async function transcribeUtterance(input: {
  readonly prepared: PreparedConnection;
  readonly pcm: Float32Array;
  readonly options: SpeechTranscriptionOptions;
  readonly signal: AbortSignal;
}): Promise<string | null> {
  const bytes = new Uint8Array(input.pcm.buffer, input.pcm.byteOffset, input.pcm.byteLength);
  const live = () => !input.signal.aborted;
  const vad = await runEnvironmentSpeech(detectEnvironmentSpeechVad(input.prepared, bytes, live), {
    signal: input.signal,
  });
  if (!vad.hasSpeech || input.signal.aborted) return null;
  const transcription = await runEnvironmentSpeech(
    transcribeEnvironmentPcm(input.prepared, bytes, input.options, live),
    { signal: input.signal },
  );
  return transcription.text;
}

export type WakeWordListenerHandle = {
  readonly stop: () => void;
};

/** Low-CPU wake-word loop: RMS gate -> Silero VAD -> Parakeet ASR -> wake-word matcher. */
export async function startWakeWordListener(input: {
  readonly prepared: PreparedConnection;
  readonly getSensitivity: () => WakeWordSensitivity;
  readonly getAliases: () => readonly string[];
  readonly getGate: () => number;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly isPaused: () => boolean;
  readonly onLevel: (level: number) => void;
  readonly onWake: (match: Extract<WakeWordMatch, { readonly matched: true }>) => void;
  readonly onError: (message: string) => void;
}): Promise<WakeWordListenerHandle> {
  const controller = new AbortController();
  const signal = controller.signal;
  let evaluating = false;
  // A segment that ends while the last one is still transcribing waits here instead of being lost.
  let pending: Float32Array | null = null;

  const evaluate = async (pcm: Float32Array) => {
    evaluating = true;
    try {
      const text = await transcribeUtterance({
        prepared: input.prepared,
        pcm,
        options: input.getTranscriptionOptions(),
        signal,
      });
      if (text === null || signal.aborted || input.isPaused()) return;
      const match = matchWakeWord(text, {
        sensitivity: input.getSensitivity(),
        aliases: input.getAliases(),
      });
      if (match.matched) {
        pending = null;
        input.onWake(match);
      }
    } catch {
      // Transient network/busy errors during standby silently resume listening.
    } finally {
      evaluating = false;
      const next = pending;
      pending = null;
      if (next && !signal.aborted && !input.isPaused()) void evaluate(next);
    }
  };

  const capture = await startUtteranceCapture({
    getGate: input.getGate,
    isPaused: input.isPaused,
    onLevel: input.onLevel,
    onError: input.onError,
    onUtterance: ({ pcm }) => {
      if (signal.aborted || input.isPaused()) return;
      if (evaluating) pending = pcm;
      else void evaluate(pcm);
    },
  });

  return {
    stop: () => {
      controller.abort();
      pending = null;
      capture.stop();
    },
  };
}
