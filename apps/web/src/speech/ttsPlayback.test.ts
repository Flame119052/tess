import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./runEnvironmentSpeech", () => ({
  runEnvironmentSpeech: vi.fn(),
}));

import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { TtsPlaybackController } from "./ttsPlayback";

class FakeAudioContext {
  static readonly instances: Array<FakeAudioContext> = [];
  static autoEnd = true;
  state: AudioContextState = "suspended";
  readonly destination = {};
  resumeCalls = 0;
  suspendCalls = 0;
  started = 0;
  closed = false;

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = "running";
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.suspendCalls += 1;
    this.state = "suspended";
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed = true;
    this.state = "closed";
    return Promise.resolve();
  }

  decodeAudioData(): Promise<AudioBuffer> {
    return Promise.resolve({ duration: 0.1 } as AudioBuffer);
  }

  createBufferSource(): AudioBufferSourceNode {
    const source = {
      buffer: null as AudioBuffer | null,
      onended: null as (() => void) | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(() => {
        this.started += 1;
        if (FakeAudioContext.autoEnd) queueMicrotask(() => source.onended?.());
      }),
      stop: vi.fn(() => {
        queueMicrotask(() => source.onended?.());
      }),
    };
    return source as unknown as AudioBufferSourceNode;
  }
}

describe("TtsPlaybackController", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.mocked(runEnvironmentSpeech).mockReset();
    vi.unstubAllGlobals();
    FakeAudioContext.instances.length = 0;
    FakeAudioContext.autoEnd = true;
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

  it("suspends its audio context when playback finishes and resumes before playing again", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.mocked(runEnvironmentSpeech).mockResolvedValue(new Uint8Array(64));
    const controller = new TtsPlaybackController();
    const fakeConnection = { environmentId: "env-1" } as never;

    try {
      await controller.speak("First sentence. Second sentence.", { prepared: fakeConnection });
      const context = FakeAudioContext.instances[0]!;
      expect(context.resumeCalls).toBe(2);
      expect(context.started).toBe(2);
      expect(context.suspendCalls).toBe(1);
      expect(context.state).toBe("suspended");

      await controller.speak("Third sentence.", { prepared: fakeConnection });
      expect(context.resumeCalls).toBe(3);
      expect(context.started).toBe(3);
      expect(context.suspendCalls).toBe(3);
      expect(context.state).toBe("suspended");
    } finally {
      controller.dispose();
    }
  });

  it("suspends its audio context immediately on cancel", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    FakeAudioContext.autoEnd = false;
    vi.mocked(runEnvironmentSpeech).mockResolvedValue(new Uint8Array(64));
    const controller = new TtsPlaybackController();
    const fakeConnection = { environmentId: "env-1" } as never;

    try {
      const speaking = controller.speak("Long sentence.", { prepared: fakeConnection });
      await vi.waitFor(() => expect(FakeAudioContext.instances[0]?.started).toBe(1));
      const context = FakeAudioContext.instances[0]!;
      expect(context.state).toBe("running");

      controller.cancel();
      await speaking;
      expect(context.state).toBe("suspended");
      expect(context.suspendCalls).toBeGreaterThanOrEqual(1);
      expect(controller.currentState.speaking).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("suspends its audio context when a sentence stream finishes", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.mocked(runEnvironmentSpeech).mockResolvedValue(new Uint8Array(64));
    const controller = new TtsPlaybackController();
    const fakeConnection = { environmentId: "env-1" } as never;

    try {
      const stream = controller.openStream({ prepared: fakeConnection });
      stream.push("Streamed sentence.");
      await stream.finish();
      const context = FakeAudioContext.instances[0]!;
      expect(context.started).toBe(1);
      expect(context.state).toBe("suspended");
      expect(context.suspendCalls).toBe(1);
    } finally {
      controller.dispose();
    }
  });
});
