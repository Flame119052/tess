import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { startUtteranceCapture } from "./wakeWordListener";

class FakeGainNode {
  readonly gain = { value: 1 };
  readonly connected: Array<unknown> = [];
  readonly disconnect = vi.fn();

  connect(target: unknown) {
    this.connected.push(target);
    return target;
  }
}

class FakeSourceNode {
  readonly connected: Array<unknown> = [];
  readonly disconnect = vi.fn();

  connect(target: unknown) {
    this.connected.push(target);
    return target;
  }
}

type FakeWorklet = {
  readonly port: {
    onmessage: ((event: { readonly data: unknown }) => void) | null;
    readonly postMessage: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
  };
  readonly connected: Array<unknown>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  onprocessorerror: (() => void) | null;
  readonly name: string;
  connect(target: unknown): unknown;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installFakeAudio(
  options: {
    readonly failRequestedSampleRate?: boolean;
    readonly initialState?: AudioContextState;
    readonly resumeGate?: Promise<void>;
  } = {},
) {
  const constructorCalls: Array<AudioContextOptions | undefined> = [];
  const contexts: Array<FakeAudioContext> = [];
  const worklets: Array<FakeWorklet> = [];

  class FakeAudioContext {
    state: AudioContextState;
    readonly sampleRate: number;
    readonly destination = { kind: "destination" };
    readonly audioWorklet = { addModule: vi.fn(async () => undefined) };
    gain: FakeGainNode | null = null;
    source: FakeSourceNode | null = null;
    resumeCalls = 0;
    suspendCalls = 0;

    constructor(contextOptions?: AudioContextOptions) {
      constructorCalls.push(contextOptions);
      if (contextOptions?.sampleRate === 16_000 && options.failRequestedSampleRate) {
        throw new DOMException("Unsupported sample rate", "NotSupportedError");
      }
      this.state = options.initialState ?? "suspended";
      this.sampleRate = contextOptions?.sampleRate ?? 48_000;
      contexts.push(this);
    }

    createGain() {
      this.gain = new FakeGainNode();
      return this.gain;
    }

    createMediaStreamSource() {
      this.source = new FakeSourceNode();
      return this.source;
    }

    resume() {
      this.resumeCalls += 1;
      if (options.resumeGate) {
        return options.resumeGate.then(() => {
          if (this.state !== "closed") this.state = "running";
        });
      }
      this.state = "running";
      return Promise.resolve();
    }

    suspend() {
      this.suspendCalls += 1;
      this.state = "suspended";
      return Promise.resolve();
    }

    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }

  class FakeAudioWorkletNode {
    readonly port = {
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      postMessage: vi.fn(),
      close: vi.fn(),
    };
    readonly connected: Array<unknown> = [];
    readonly disconnect = vi.fn();
    onprocessorerror: (() => void) | null = null;
    readonly name: string;

    constructor(
      readonly context: unknown,
      name: string,
    ) {
      this.name = name;
      worklets.push(this);
    }

    connect(target: unknown) {
      this.connected.push(target);
      return target;
    }
  }

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  return { constructorCalls, contexts, worklets };
}

function installMicrophoneWithTrackListener() {
  const stop = vi.fn();
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    stop,
    addEventListener: (type: string, listener: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    },
  };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia,
    },
  } as unknown as Navigator);
  const fireEnded = () => {
    for (const listener of listeners.get("ended") ?? []) listener();
  };
  return { stop, fireEnded };
}

function installMicrophone() {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia,
    },
  } as unknown as Navigator);
  return { getUserMedia, stop };
}

describe("startUtteranceCapture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("requests 16 kHz and routes the worklet through a muted gain node", async () => {
    const audio = installFakeAudio();
    const { stop } = installMicrophone();
    const onUtterance = vi.fn();

    const handle = await startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => false,
      onLevel: vi.fn(),
      onUtterance,
      onError: vi.fn(),
    });
    try {
      expect(audio.constructorCalls).toEqual([{ sampleRate: 16_000 }]);
      const context = audio.contexts[0]!;
      const node = audio.worklets[0]!;
      expect(context.state).toBe("running");
      expect(context.source?.connected).toEqual([node]);
      expect(node.connected).toEqual([context.gain]);
      expect(context.gain?.gain.value).toBe(0);
      expect(context.gain?.connected).toEqual([context.destination]);
    } finally {
      handle.stop();
    }
    expect(stop).toHaveBeenCalledOnce();
    expect(audio.worklets[0]!.port.close).toHaveBeenCalledOnce();
    expect(audio.contexts[0]?.state).toBe("closed");
  });

  it("falls back to the default AudioContext when 16 kHz is unsupported", async () => {
    const audio = installFakeAudio({ failRequestedSampleRate: true });
    installMicrophone();

    const handle = await startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => false,
      onLevel: vi.fn(),
      onUtterance: vi.fn(),
      onError: vi.fn(),
    });
    try {
      expect(audio.constructorCalls).toEqual([{ sampleRate: 16_000 }, undefined]);
      expect(audio.contexts[0]?.sampleRate).toBe(48_000);
    } finally {
      handle.stop();
    }
  });

  it("reports microphone loss once when the OS ends the track, and not after stop", async () => {
    installFakeAudio();
    const { fireEnded } = installMicrophoneWithTrackListener();
    const onError = vi.fn();

    const handle = await startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => false,
      onLevel: vi.fn(),
      onUtterance: vi.fn(),
      onError,
    });
    fireEnded();
    fireEnded();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toContain("revoked");

    handle.stop();
    fireEnded();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("cleans up when the track ends during startup and never signals success afterwards", async () => {
    const resumeGate = deferred<void>();
    const audio = installFakeAudio({ resumeGate: resumeGate.promise });
    const { fireEnded } = installMicrophoneWithTrackListener();
    const onError = vi.fn();

    const starting = startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => false,
      onLevel: vi.fn(),
      onUtterance: vi.fn(),
      onError,
    });
    await vi.waitFor(() => expect(audio.contexts[0]?.resumeCalls).toBe(1));

    // Track ends while resume() is still pending: cleanup must not throw, defer,
    // or leave the interval/worklet-start behind once the await settles.
    expect(() => fireEnded()).not.toThrow();
    expect(onError).toHaveBeenCalledOnce();
    resumeGate.resolve(undefined);

    // Startup loss rejects instead of resolving a dead handle a caller could
    // mistake for a working listener (which would clear the failure just shown).
    await expect(starting).rejects.toThrow("revoked");
    expect(audio.worklets[0]!.port.postMessage).not.toHaveBeenCalledWith("start");
    expect(audio.contexts[0]?.state).toBe("closed");

    fireEnded();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("propagates a resume() failure and cleans up instead of reporting success", async () => {
    const resumeGate = deferred<void>();
    const audio = installFakeAudio({ resumeGate: resumeGate.promise });
    const { stop } = installMicrophone();
    const onError = vi.fn();

    const starting = startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => false,
      onLevel: vi.fn(),
      onUtterance: vi.fn(),
      onError,
    });
    await vi.waitFor(() => expect(audio.contexts[0]?.resumeCalls).toBe(1));
    resumeGate.reject(new Error("audio device busy"));

    await expect(starting).rejects.toThrow("audio device busy");
    expect(audio.contexts[0]?.state).toBe("closed");
    expect(stop).toHaveBeenCalled();
    expect(audio.worklets[0]!.port.postMessage).not.toHaveBeenCalledWith("start");
    // The caller reports resume failures; the capture itself stays silent here.
    expect(onError).not.toHaveBeenCalled();
  });

  it("suspends the audio context while paused, drops buffered audio, and resumes when unpaused", async () => {
    const audio = installFakeAudio({ initialState: "running" });
    installMicrophone();
    let paused = true;
    const levels: Array<number> = [];
    const onPcm = vi.fn();

    const handle = await startUtteranceCapture({
      getGate: () => 0.1,
      isPaused: () => paused,
      onLevel: (level) => levels.push(level),
      onPcm,
      onUtterance: vi.fn(),
      onError: vi.fn(),
    });
    try {
      const context = audio.contexts[0]!;
      const node = audio.worklets[0]!;
      await vi.waitFor(() => expect(context.state).toBe("suspended"));
      expect(context.resumeCalls).toBe(0);
      expect(context.suspendCalls).toBe(1);

      node.port.onmessage?.({ data: 0.5 });
      node.port.onmessage?.({ data: new Float32Array([0.2]) });
      expect(levels.at(-1)).toBe(0);
      expect(onPcm).not.toHaveBeenCalled();

      paused = false;
      await vi.waitFor(() => expect(context.state).toBe("running"));
      expect(context.resumeCalls).toBeGreaterThanOrEqual(1);

      node.port.onmessage?.({ data: 0.4 });
      expect(levels.at(-1)).toBe(0.4);

      paused = true;
      await vi.waitFor(() => expect(context.state).toBe("suspended"));
      expect(context.suspendCalls).toBeGreaterThanOrEqual(2);
    } finally {
      handle.stop();
    }
    expect(audio.contexts[0]?.state).toBe("closed");
  });
});
