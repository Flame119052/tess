import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./runEnvironmentSpeech", () => ({
  runEnvironmentSpeech: vi.fn(),
}));

import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { TtsPlaybackController } from "./ttsPlayback";

describe("TtsPlaybackController", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("streams sentences sequentially and falls back to browser speechSynthesis when server TTS is unavailable", async () => {
    const spoken: string[] = [];
    const cancelSpy = vi.fn();

    class FakeUtterance {
      text: string;
      rate = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }

    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    vi.stubGlobal("window", {
      speechSynthesis: {
        speak: (utterance: FakeUtterance) => {
          spoken.push(utterance.text);
          queueMicrotask(() => utterance.onend?.());
        },
        cancel: cancelSpy,
      },
    });

    const controller = new TtsPlaybackController();
    const seenStates: string[] = [];
    controller.subscribe((state) => {
      if (state.speaking) seenStates.push(state.currentSentence);
    });

    await controller.speak("First sentence. Second sentence!", {
      prepared: null,
      rate: 1.1,
    });

    expect(spoken).toEqual(["First sentence.", "Second sentence!"]);
    expect(seenStates).toEqual(["First sentence.", "Second sentence!"]);
    expect(controller.currentState.speaking).toBe(false);
    controller.dispose();
  });

  it("strips expressive directives and applies their tone speed to browser fallback speech", async () => {
    const spoken: Array<{ text: string; rate: number }> = [];

    class FakeUtterance {
      text: string;
      rate = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }

    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    vi.stubGlobal("window", {
      speechSynthesis: {
        speak: (utterance: FakeUtterance) => {
          spoken.push({ text: utterance.text, rate: utterance.rate });
          queueMicrotask(() => utterance.onend?.());
        },
        cancel: vi.fn(),
      },
    });

    const controller = new TtsPlaybackController();
    await controller.speak('Hi. <tone style="dry_wit">That is <em>definitely</em> fine.</tone>', {
      prepared: null,
      rate: 1,
    });

    expect(spoken).toEqual([
      { text: "Hi.", rate: 1 },
      { text: "That is definitely fine.", rate: 0.92 },
    ]);
    controller.dispose();
  });

  it("aborts in-flight TTS fetch and halts playback immediately on barge-in cancel", async () => {
    const cancelSpy = vi.fn();
    vi.stubGlobal("window", {
      speechSynthesis: {
        speak: vi.fn(),
        cancel: cancelSpy,
      },
    });

    let capturedSignal: AbortSignal | undefined;
    vi.mocked(runEnvironmentSpeech).mockImplementation(((
      _effect: unknown,
      options?: { readonly signal?: AbortSignal },
    ) => {
      capturedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    }) as typeof runEnvironmentSpeech);

    const controller = new TtsPlaybackController();
    const fakeConnection = {
      environmentId: "env-1",
    } as never;

    const speakingPromise = controller.speak("First sentence. Second sentence.", {
      prepared: fakeConnection,
    });

    // Wait a tick for the fetch to start, then trigger instant barge-in cancellation.
    await Promise.resolve();
    controller.cancel();
    await speakingPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(cancelSpy).toHaveBeenCalled();
    expect(controller.currentState.speaking).toBe(false);
    controller.dispose();
  });
});
