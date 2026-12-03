export const WAKE_FRAME_SAMPLES = 1_280; // 80 ms at 16 kHz (openWakeWord frame size)

export interface WakeDetectorConfig {
  readonly modelPath: string | null;
  readonly threshold: number;
  readonly cooldownMs: number;
  readonly minConsecutiveFrames: number;
}

export interface WakeDetectionEvent {
  readonly detected: boolean;
  readonly score: number;
  readonly threshold: number;
  readonly frameIndex: number;
  readonly source: "openwakeword_onnx" | "stt_regex_fallback";
}

/**
 * Splits arbitrary incoming 16 kHz float32 PCM chunks into exact 80 ms (1280-sample) int16 frames
 * expected by openWakeWord (Issue #9), retaining trailing partial samples across calls.
 */
export class Pcm80msFrameChunker {
  private residual = new Int16Array(0);

  pushFloat32(pcm: Float32Array): Int16Array[] {
    const incoming = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const clamped = Math.max(-1, Math.min(1, pcm[i]!));
      incoming[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return this.pushInt16(incoming);
  }

  pushInt16(incoming: Int16Array): Int16Array[] {
    const combined = new Int16Array(this.residual.length + incoming.length);
    combined.set(this.residual, 0);
    combined.set(incoming, this.residual.length);

    const frames: Int16Array[] = [];
    let offset = 0;
    while (offset + WAKE_FRAME_SAMPLES <= combined.length) {
      frames.push(combined.slice(offset, offset + WAKE_FRAME_SAMPLES));
      offset += WAKE_FRAME_SAMPLES;
    }
    this.residual = combined.slice(offset);
    return frames;
  }

  reset(): void {
    this.residual = new Int16Array(0);
  }

  pendingSamples(): number {
    return this.residual.length;
  }
}

/**
 * Debounced wake trigger with hysteresis and cooldown so a single "Tess" utterance fires once,
 * and falls back gracefully to STT + regex when no trained `tess.onnx` model is installed.
 */
export class WakeDetectorStateMachine {
  private consecutiveHits = 0;
  private lastTriggeredAtMs = -Infinity;
  private frameIndex = 0;
  private readonly cfg: WakeDetectorConfig;

  constructor(config?: Partial<WakeDetectorConfig>) {
    this.cfg = {
      modelPath: config?.modelPath ?? null,
      threshold: config?.threshold ?? 0.5,
      cooldownMs: config?.cooldownMs ?? 1_500,
      minConsecutiveFrames: config?.minConsecutiveFrames ?? 2,
    };
  }

  get mode(): "openwakeword_onnx" | "stt_regex_fallback" {
    return this.cfg.modelPath ? "openwakeword_onnx" : "stt_regex_fallback";
  }

  scoreFrame(score: number, nowMs: number): WakeDetectionEvent {
    const idx = this.frameIndex++;
    const cooledDown = nowMs - this.lastTriggeredAtMs >= this.cfg.cooldownMs;
    if (!cooledDown) {
      this.consecutiveHits = 0;
      return {
        detected: false,
        score: Number(score.toFixed(4)),
        threshold: this.cfg.threshold,
        frameIndex: idx,
        source: this.mode,
      };
    }

    if (score >= this.cfg.threshold) {
      this.consecutiveHits++;
    } else {
      this.consecutiveHits = 0;
    }

    const detected = this.consecutiveHits >= this.cfg.minConsecutiveFrames;

    if (detected) {
      this.lastTriggeredAtMs = nowMs;
      this.consecutiveHits = 0;
    }

    return {
      detected,
      score: Number(score.toFixed(4)),
      threshold: this.cfg.threshold,
      frameIndex: idx,
      source: this.mode,
    };
  }

  reset(): void {
    this.consecutiveHits = 0;
    this.frameIndex = 0;
  }
}
