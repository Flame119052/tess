import {
  detectEnvironmentSpeechVad,
  getEnvironmentWakeStatus,
  getEnvironmentWakeStreamUrl,
  openWakeWordStream,
  saveEnvironmentWakeRecording,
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
const PAUSE_POLL_MS = 100;
const SILENCE_HOLD_MS = 650;
const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 5;
const MIN_UTTERANCE_SAMPLES = SAMPLE_RATE * 0.35;
// Four half-second chunks keep two seconds of opt-in wake context plus the consonant that opened the gate.
const PREROLL_CHUNKS = 4;

/**
 * Fires once if the OS ends a microphone track (permission revoked, device
 * unplugged). Returns a cleanup that detaches the listeners.
 */
export function watchMicrophoneTracks(stream: MediaStream, onEnded: () => void): () => void {
  let fired = false;
  const cleanups: Array<() => void> = [];
  for (const track of stream.getTracks()) {
    if (typeof track.addEventListener !== "function") continue;
    const listener = () => {
      if (fired) return;
      fired = true;
      onEnded();
    };
    track.addEventListener("ended", listener);
    cleanups.push(() => track.removeEventListener("ended", listener));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * Startup microphone loss already reported through the capture's onError callback;
 * callers must not report it a second time when the start promise rejects.
 */
export function wasReportedMicrophoneStartupLoss(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "alreadyReported" in error &&
    (error as { readonly alreadyReported?: unknown }).alreadyReported === true
  );
}

function microphoneStartupLostError(): Error & { readonly alreadyReported: true } {
  return Object.assign(
    new Error(m(msg("Microphone permission was revoked or the device disconnected."))),
    { alreadyReported: true as const },
  );
}

export type Utterance = { readonly pcm: Float32Array; readonly peakLevel: number };

export type UtteranceCaptureHandle = { readonly stop: () => void };

/** Opens the microphone and emits each spoken segment the level gate brackets. */
export async function startUtteranceCapture(input: {
  readonly getGate: () => number;
  readonly isPaused: () => boolean;
  readonly onLevel: (level: number) => void;
  readonly onPcm?: (pcm: Float32Array) => void;
  readonly onUtterance: (utterance: Utterance) => void;
  readonly onError: (message: string) => void;
}): Promise<UtteranceCaptureHandle> {
  const controller = new AbortController();
  const signal = controller.signal;

  const microphoneId = await chooseRecordingMicrophone();
  const stream = await requestMicrophone(microphoneId, signal);
  const context = (() => {
    try {
      return new AudioContext({ sampleRate: SAMPLE_RATE });
    } catch {
      return new AudioContext();
    }
  })();
  await context.audioWorklet.addModule(workletUrl);

  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  const gain = context.createGain();
  gain.gain.value = 0;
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

  let paused = input.isPaused();
  let stopped = false;
  let transition = Promise.resolve();
  const discardBufferedAudio = () => {
    reset();
    preRoll.length = 0;
    input.onLevel(0);
  };
  const applyPause = (targetPaused: boolean) => {
    if (stopped || signal.aborted) return Promise.resolve();
    if (targetPaused) return context.state === "running" ? context.suspend() : Promise.resolve();
    return context.state === "suspended" ? context.resume() : Promise.resolve();
  };
  const syncPaused = () => {
    const nextPaused = input.isPaused();
    if (nextPaused === paused) return;
    paused = nextPaused;
    if (paused) discardBufferedAudio();
    transition = transition.then(() => applyPause(nextPaused)).catch(() => undefined);
  };

  node.port.onmessage = ({
    data,
  }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "limit">) => {
    if (signal.aborted) return;
    syncPaused();
    if (typeof data === "number") {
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
      if (paused) return;
      input.onPcm?.(data);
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

  let trackLossReported = false;
  let pauseTimer: ReturnType<typeof setInterval> | undefined;
  const stopWatchingTracks = watchMicrophoneTracks(stream, () => {
    if (trackLossReported || stopped) return;
    trackLossReported = true;
    // A dead track ends the whole capture: context, stream, and pause timer all stop,
    // so nothing keeps polling a microphone that no longer exists.
    stopCapture();
    input.onError(m(msg("Microphone permission was revoked or the device disconnected.")));
  });

  const source = context.createMediaStreamSource(stream);
  source.connect(node);
  // Zero gain keeps the worklet clocked through destination without routing mic audio to speakers.
  node.connect(gain);
  gain.connect(context.destination);
  try {
    if (paused) {
      discardBufferedAudio();
      if (context.state === "running") await context.suspend().catch(() => undefined);
    } else {
      await context.resume();
    }
  } catch (error) {
    const lossReported = trackLossReported;
    stopCapture();
    // Track loss already reported once via onError; a close-induced resume
    // rejection after that must not surface as a second failure signal. Keyed on
    // trackLossReported, not stopped: stopCapture sets stopped unconditionally.
    throw lossReported ? microphoneStartupLostError() : error;
  }
  // Track loss during startup already ran stopCapture and reported via onError.
  // Reject instead of resolving a dead handle, so no caller can mistake this
  // failed capture for a working listener or clear the failure it just showed.
  if (stopped) throw microphoneStartupLostError();
  pauseTimer = setInterval(syncPaused, PAUSE_POLL_MS);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  function stopCapture() {
    if (stopped) return;
    stopped = true;
    stopWatchingTracks();
    if (pauseTimer !== undefined) clearInterval(pauseTimer);
    controller.abort();
    source.disconnect();
    node.disconnect();
    gain.disconnect();
    node.port.close();
    stream.getTracks().forEach((track) => track.stop());
    void context.close().catch(() => undefined);
    input.onLevel(0);
  }

  return { stop: stopCapture };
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
  let wakeStream: ReturnType<typeof openWakeWordStream> | null = null;
  let onnxActive = false;
  let lastOnnxWakeAt = 0;

  try {
    const wakeStatus = await runEnvironmentSpeech(getEnvironmentWakeStatus(input.prepared), {
      signal,
    });
    if (!signal.aborted && wakeStatus.settings.modelPath.trim().length > 0) {
      const url = await runEnvironmentSpeech(getEnvironmentWakeStreamUrl(input.prepared), {
        signal,
      });
      wakeStream = openWakeWordStream({
        url,
        signal,
        canSend: () => !signal.aborted && !input.isPaused(),
        onReady: ({ activeBackend }) => {
          onnxActive = activeBackend === "openwakeword_onnx";
        },
        onWake: () => {
          if (onnxActive) lastOnnxWakeAt = Date.now();
        },
        onError: () => {
          onnxActive = false;
        },
      });
    }
  } catch {
    wakeStream = null;
  }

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
      const textMatch = matchWakeWord(text, {
        sensitivity: input.getSensitivity(),
        aliases: input.getAliases(),
      });
      const onnxWake = onnxActive && Date.now() - lastOnnxWakeAt <= 6_000;
      const match =
        onnxActive && onnxWake && !textMatch.matched
          ? {
              matched: true as const,
              wakePhrase: "Tess",
              command: text.trim(),
              isStandalone: text.trim().length === 0,
            }
          : textMatch;
      if (match.matched && (!onnxActive || onnxWake)) {
        pending = null;
        const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        void runEnvironmentSpeech(saveEnvironmentWakeRecording(input.prepared, bytes), {
          signal,
        }).catch(() => undefined);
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

  let capture: Awaited<ReturnType<typeof startUtteranceCapture>>;
  try {
    capture = await startUtteranceCapture({
      getGate: input.getGate,
      isPaused: input.isPaused,
      onLevel: input.onLevel,
      onPcm: (pcm) => wakeStream?.feed(pcm),
      onError: input.onError,
      onUtterance: ({ pcm }) => {
        if (signal.aborted || input.isPaused()) return;
        if (evaluating) pending = pcm;
        else void evaluate(pcm);
      },
    });
  } catch (error) {
    wakeStream?.close();
    throw error;
  }

  return {
    stop: () => {
      controller.abort();
      pending = null;
      wakeStream?.close();
      capture.stop();
    },
  };
}
