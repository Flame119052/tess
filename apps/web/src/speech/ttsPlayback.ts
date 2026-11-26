import { synthesizeEnvironmentTts } from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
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
    },
  ): Promise<void> {
    const sentences = splitTtsSentences(text);
    if (sentences.length === 0) return;

    this.cancel();
    const runId = this.generation;
    const controller = new AbortController();
    this.activeAbort = controller;

    const fetchSentence = (sentence: string): Promise<Uint8Array | null> => {
      if (!options.prepared || controller.signal.aborted) return Promise.resolve(null);
      return runEnvironmentSpeech(
        synthesizeEnvironmentTts(
          options.prepared,
          {
            text: sentence,
            ...(options.voiceId ? { voiceId: options.voiceId } : {}),
            ...(options.rate !== undefined ? { rate: options.rate } : {}),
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
          currentSentence: sentence,
          pendingSentences: sentences.length - index - 1,
        });

        const currentFetch = nextFetch ?? fetchSentence(sentence);
        // Prefetch the next sentence while playing the current one for seamless transitions.
        nextFetch = index + 1 < sentences.length ? fetchSentence(sentences[index + 1]!) : null;

        const wavBytes = await currentFetch;
        if (runId !== this.generation || controller.signal.aborted) return;

        if (wavBytes && wavBytes.byteLength > 44) {
          const played = await this.playWav(wavBytes, controller.signal);
          if (played) continue;
        }
        if (runId !== this.generation || controller.signal.aborted) return;
        await this.speakWithBrowserFallback(sentence, options.rate ?? 1.0, controller.signal);
      }
    } finally {
      if (runId === this.generation) {
        if (this.activeAbort === controller) this.activeAbort = null;
        this.publish(IDLE_STATE);
      }
    }
  }

  private async playWav(wavBytes: Uint8Array, signal: AbortSignal): Promise<boolean> {
    const ctx = this.ensureAudioContext();
    if (!ctx) return false;
    try {
      if (ctx.state === "suspended") await ctx.resume();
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
