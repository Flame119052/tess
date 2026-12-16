import { synthesizeEnvironmentTts } from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { parseExpressiveSpeech, toKokoroSegmentOptions } from "@t3tools/shared/expressiveSpeech";
import { splitTtsSentences } from "@t3tools/shared/tts";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

export type TtsPlaybackState = {
  readonly speaking: boolean;
  readonly currentSentence: string;
  readonly pendingSentences: number;
};

const IDLE_STATE: TtsPlaybackState = {
  speaking: false,
  currentSentence: "",
  pendingSentences: 0,
};

type TtsSpeechUnit = {
  readonly text: string;
  readonly rate: number;
  readonly pauseBeforeMs: number;
  readonly direction: string;
};

function speechUnits(text: string, baseRate: number): readonly TtsSpeechUnit[] {
  const units: TtsSpeechUnit[] = [];
  for (const segment of parseExpressiveSpeech(text).segments) {
    const kokoro = toKokoroSegmentOptions(segment, baseRate);
    splitTtsSentences(kokoro.text).forEach((sentence, index) => {
      units.push({
        text: sentence,
        rate: kokoro.speed,
        pauseBeforeMs: index === 0 ? kokoro.pauseBeforeMs : 0,
        direction: segment.tone,
      });
    });
  }
  return units;
}

function waitForPause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve(!signal.aborted);
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** One streaming reply's speech: sentences go in as they arrive, and it ends when `finish` does. */
export interface TtsSentenceStream {
  readonly push: (sentence: string) => void;
  readonly setDirection: (direction: string) => void;
  readonly finish: () => Promise<void>;
  readonly cancel: () => void;
}

/**
 * Plays a crisp, subtle two-tone rising chime when "Tess" wakes up, using Web Audio API
 * so no audio assets need to be bundled.
 */
export function playWakeChime(): void {
  if (typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const playTone = (freq: number, start: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.08, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.02);
    };
    playTone(587.33, now, 0.09);
    playTone(880, now + 0.075, 0.14);
    window.setTimeout(() => {
      void ctx.close().catch(() => undefined);
    }, 350);
  } catch {
    // Ignore autoplay/audio device failures.
  }
}

/**
 * Sentence-by-sentence streaming TTS player with prefetching, instant barge-in cancellation,
 * and automatic zero-RAM browser Web Speech API fallback.
 */
export class TtsPlaybackController {
  private audioContext: AudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeAbort: AbortController | null = null;
  private generation = 0;
  private state: TtsPlaybackState = IDLE_STATE;
  private readonly listeners = new Set<(state: TtsPlaybackState) => void>();

  get currentState(): TtsPlaybackState {
    return this.state;
  }

  subscribe(listener: (state: TtsPlaybackState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(next: TtsPlaybackState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }

  private ensureAudioContext(): AudioContext | null {
    if (typeof AudioContext === "undefined") return null;
    if (!this.audioContext || this.audioContext.state === "closed") {
      this.audioContext = new AudioContext();
    }
    return this.audioContext;
  }

  private suspendAudioContext(): void {
    const context = this.audioContext;
    if (!context || context.state === "closed") return;
    void context.suspend().catch(() => undefined);
  }

  /**
   * Immediately halts audio playback, aborts all in-flight TTS HTTP requests, and cancels Web Speech.
   */
  cancel(): void {
    this.generation += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Source may already be stopped.
      }
      this.activeSource = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore unavailable speech synthesis.
      }
    }
    if (this.state.speaking) {
      this.publish(IDLE_STATE);
    }
    this.suspendAudioContext();
  }

  dispose(): void {
    this.cancel();
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    this.listeners.clear();
  }

  async speak(
    text: string,
    options: {
      readonly prepared: PreparedConnection | null;
      readonly voiceId?: string;
      readonly rate?: number;
      readonly direction?: string;
    },
  ): Promise<void> {
    const sentences = speechUnits(text, options.rate ?? 1.0);
    if (sentences.length === 0) return;

    this.cancel();
    const runId = this.generation;
    const controller = new AbortController();
    this.activeAbort = controller;

    const fetchSentence = (unit: TtsSpeechUnit): Promise<Uint8Array | null> => {
      if (!options.prepared || controller.signal.aborted) return Promise.resolve(null);
      return runEnvironmentSpeech(
        synthesizeEnvironmentTts(
          options.prepared,
          {
            text: unit.text,
            ...(options.voiceId ? { voiceId: options.voiceId } : {}),
            rate: unit.rate,
            direction: options.direction || unit.direction,
          },
          () => !controller.signal.aborted,
        ),
        { signal: controller.signal },
      ).catch(() => null);
    };

    try {
      let nextFetch: Promise<Uint8Array | null> | null = fetchSentence(sentences[0]!);
      for (let index = 0; index < sentences.length; index += 1) {
        if (runId !== this.generation || controller.signal.aborted) return;
        const sentence = sentences[index]!;
        this.publish({
          speaking: true,
          currentSentence: sentence.text,
          pendingSentences: sentences.length - index - 1,
        });

        const currentFetch = nextFetch ?? fetchSentence(sentence);
        // Prefetch the next sentence while playing the current one for seamless transitions.
        nextFetch = index + 1 < sentences.length ? fetchSentence(sentences[index + 1]!) : null;

        const wavBytes = await currentFetch;
        if (runId !== this.generation || controller.signal.aborted) return;
        if (!(await waitForPause(sentence.pauseBeforeMs, controller.signal))) return;

        if (wavBytes && wavBytes.byteLength > 44) {
          const played = await this.playWav(wavBytes, controller.signal);
          if (played) continue;
        }
        if (runId !== this.generation || controller.signal.aborted) return;
        await this.speakWithBrowserFallback(sentence.text, sentence.rate, controller.signal);
      }
    } finally {
      if (runId === this.generation) {
        if (this.activeAbort === controller) this.activeAbort = null;
        this.publish(IDLE_STATE);
        this.suspendAudioContext();
      }
    }
  }

  /**
   * Streams sentences into one playback run, so a reply can start speaking while the rest of it is
   * still arriving. A new stream, or `cancel`, ends the one before it.
   */
  openStream(options: {
    readonly prepared: PreparedConnection | null;
    readonly voiceId?: string;
    readonly rate?: number;
  }): TtsSentenceStream {
    this.cancel();
    const runId = this.generation;
    const controller = new AbortController();
    this.activeAbort = controller;
    const queue: TtsSpeechUnit[] = [];
    let direction: string | undefined;
    let running: Promise<void> | null = null;
    let closed = false;

    const live = () => runId === this.generation && !controller.signal.aborted;
    const synthesize = (unit: TtsSpeechUnit): Promise<Uint8Array | null> => {
      if (!options.prepared || !live()) return Promise.resolve(null);
      return runEnvironmentSpeech(
        synthesizeEnvironmentTts(
          options.prepared,
          {
            text: unit.text,
            ...(options.voiceId ? { voiceId: options.voiceId } : {}),
            rate: unit.rate,
            direction: direction || unit.direction,
          },
          () => !controller.signal.aborted,
        ),
        { signal: controller.signal },
      ).catch(() => null);
    };

    const play = async (unit: TtsSpeechUnit): Promise<void> => {
      const wavBytes = await synthesize(unit);
      if (!live()) return;
      if (!(await waitForPause(unit.pauseBeforeMs, controller.signal))) return;
      if (
        wavBytes &&
        wavBytes.byteLength > 44 &&
        (await this.playWav(wavBytes, controller.signal))
      ) {
        return;
      }
      if (!live()) return;
      await this.speakWithBrowserFallback(unit.text, unit.rate, controller.signal);
    };

    const drain = (): Promise<void> => {
      running ??= (async () => {
        try {
          while (queue.length > 0) {
            if (!live()) return;
            const sentence = queue.shift()!;
            this.publish({
              speaking: true,
              currentSentence: sentence.text,
              pendingSentences: queue.length,
            });
            await play(sentence);
          }
        } finally {
          running = null;
          // A sentence pushed during the last await keeps the run alive instead of ending it.
          if (queue.length > 0 && live()) void drain();
          else if (live()) {
            if (this.activeAbort === controller) this.activeAbort = null;
            this.publish(IDLE_STATE);
            this.suspendAudioContext();
          }
        }
      })();
      return running;
    };

    return {
      push: (sentence) => {
        if (closed || !live()) return;
        const parts = speechUnits(sentence.trim(), options.rate ?? 1.0);
        if (parts.length === 0) return;
        queue.push(...parts);
        void drain();
      },
      setDirection: (nextDirection) => {
        direction = nextDirection.trim().slice(0, 280) || undefined;
      },
      finish: async () => {
        closed = true;
        // Await the whole run, including anything queued while it played.
        for (let pending = running; pending !== null; pending = running) await pending;
      },
      cancel: () => {
        closed = true;
        queue.length = 0;
        this.cancel();
      },
    };
  }

  private async playWav(wavBytes: Uint8Array, signal: AbortSignal): Promise<boolean> {
    const ctx = this.ensureAudioContext();
    if (!ctx) return false;
    try {
      await ctx.resume();
      const copy = new ArrayBuffer(wavBytes.byteLength);
      new Uint8Array(copy).set(wavBytes);
      const audioBuffer = await ctx.decodeAudioData(copy);
      if (signal.aborted) return true;
      await new Promise<void>((resolve) => {
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(ctx.destination);
        this.activeSource = source;
        const finish = () => {
          signal.removeEventListener("abort", onAbort);
          if (this.activeSource === source) this.activeSource = null;
          resolve();
        };
        const onAbort = () => {
          try {
            source.stop();
          } catch {
            // Already stopped.
          }
          finish();
        };
        source.onended = finish;
        signal.addEventListener("abort", onAbort, { once: true });
        source.start(0);
      });
      return true;
    } catch {
      return false;
    }
  }

  private speakWithBrowserFallback(
    sentence: string,
    rate: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(sentence);
      utterance.rate = Math.max(0.5, Math.min(2.0, rate));
      const finish = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore.
        }
        finish();
      };
      utterance.onend = finish;
      utterance.onerror = finish;
      signal.addEventListener("abort", onAbort, { once: true });
      window.speechSynthesis.speak(utterance);
    });
  }
}
