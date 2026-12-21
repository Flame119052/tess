export type PartialTranscriptionScheduler = {
  /** Runs one interim transcription when due; concurrent and too-soon calls are dropped. */
  readonly maybeRun: () => void;
  readonly reset: () => void;
};

/**
 * Throttles interim (partial) transcription of an in-progress command capture.
 * At most one transcription is in flight and calls within `minIntervalMs` of the
 * last start are dropped, so capturing speech never queues unbounded work.
 * `snapshot` must return the audio captured so far; it is read only when due.
 */
export function createPartialTranscriptionScheduler(input: {
  readonly snapshot: () => Uint8Array;
  readonly transcribe: (pcm: Uint8Array) => Promise<string>;
  readonly onPartial: (text: string) => void;
  readonly minIntervalMs?: number;
  readonly now?: () => number;
}): PartialTranscriptionScheduler {
  const minIntervalMs = input.minIntervalMs ?? 2_500;
  const now = input.now ?? Date.now;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let inFlight = false;
  let generation = 0;

  return {
    maybeRun: () => {
      if (inFlight) return;
      const startedAt = now();
      if (startedAt - lastStartedAt < minIntervalMs) return;
      const pcm = input.snapshot();
      if (pcm.byteLength === 0) return;
      lastStartedAt = startedAt;
      inFlight = true;
      const runGeneration = generation;
      void input
        .transcribe(pcm)
        .then((text) => {
          if (runGeneration === generation) input.onPartial(text.trim());
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    },
    reset: () => {
      generation += 1;
      inFlight = false;
      lastStartedAt = Number.NEGATIVE_INFINITY;
    },
  };
}
