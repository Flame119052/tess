import { describe, expect, it, vi } from "vite-plus/test";

import { createPartialTranscriptionScheduler } from "./partialTranscription";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createPartialTranscriptionScheduler", () => {
  it("transcribes a snapshot and reports the trimmed partial text", async () => {
    const onPartial = vi.fn();
    const scheduler = createPartialTranscriptionScheduler({
      snapshot: () => new Uint8Array([1, 2, 3]),
      transcribe: async () => "  list my threads  ",
      onPartial,
      now: () => 0,
    });

    scheduler.maybeRun();
    await vi.waitFor(() => expect(onPartial).toHaveBeenCalledWith("list my threads"));
  });

  it("drops calls while one is in flight or within the interval, then runs again when due", async () => {
    let nowMs = 0;
    const gate = deferred<string>();
    const transcribe = vi.fn(() => gate.promise);
    const onPartial = vi.fn();
    const scheduler = createPartialTranscriptionScheduler({
      snapshot: () => new Uint8Array([1]),
      transcribe,
      onPartial,
      minIntervalMs: 2_500,
      now: () => nowMs,
    });

    scheduler.maybeRun();
    scheduler.maybeRun();
    expect(transcribe).toHaveBeenCalledOnce();

    gate.resolve("first");
    await vi.waitFor(() => expect(onPartial).toHaveBeenCalledWith("first"));

    nowMs = 1_000;
    scheduler.maybeRun();
    expect(transcribe).toHaveBeenCalledOnce();

    nowMs = 2_500;
    scheduler.maybeRun();
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it("never reports a partial from before a reset, and swallows transcription failures", async () => {
    const gate = deferred<string>();
    const onPartial = vi.fn();
    const failing = createPartialTranscriptionScheduler({
      snapshot: () => new Uint8Array([1]),
      transcribe: async () => {
        throw new Error("busy");
      },
      onPartial,
      now: () => 0,
    });
    failing.maybeRun();
    await Promise.resolve();
    await Promise.resolve();
    expect(onPartial).not.toHaveBeenCalled();

    const scheduler = createPartialTranscriptionScheduler({
      snapshot: () => new Uint8Array([1]),
      transcribe: () => gate.promise,
      onPartial,
      now: () => 0,
    });
    scheduler.maybeRun();
    scheduler.reset();
    gate.resolve("stale");
    // The scheduler's reaction was attached before this await, so it has run by now:
    // a stale partial would already have been reported if the generation guard broke.
    await gate.promise;
    await Promise.resolve();
    expect(onPartial).not.toHaveBeenCalled();
  });

  it("does nothing without captured audio", () => {
    const transcribe = vi.fn(async () => "text");
    const scheduler = createPartialTranscriptionScheduler({
      snapshot: () => new Uint8Array(0),
      transcribe,
      onPartial: vi.fn(),
      now: () => 0,
    });

    scheduler.maybeRun();
    expect(transcribe).not.toHaveBeenCalled();
  });
});
