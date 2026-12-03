export interface VoiceAffectFeatures {
  readonly durationSec: number;
  readonly speechDurationSec: number;
  readonly speechRatio: number;
  readonly leadingSilenceMs: number;
  readonly pauseCount: number;
  readonly longestPauseMs: number;
  readonly rmsDb: number;
  readonly energyRangeDb: number;
  readonly pitchMedianHz: number | null;
  readonly pitchRangeSemitones: number;
  readonly pitchSlopeSemitonesPerSec: number;
  readonly voicedFrameRatio: number;
  readonly estimatedSyllablesPerSec: number;
  readonly lengtheningIndex: number;
}

export interface OwnerProsodyBaseline {
  readonly rmsDbMean: number;
  readonly rmsDbStd: number;
  readonly pitchMedianHzMean: number;
  readonly pitchRangeSemitonesMean: number;
  readonly pitchRangeSemitonesStd: number;
  readonly syllablesPerSecMean: number;
  readonly syllablesPerSecStd: number;
}

export type VoiceToneLabel =
  | "neutral"
  | "flat_deadpan"
  | "animated"
  | "urgent_tense"
  | "quiet_tired"
  | "questioning";

export type SarcasmLikelihood = "low" | "possible" | "elevated";

export interface VoiceAffectResult {
  readonly features: VoiceAffectFeatures;
  readonly tone: VoiceToneLabel;
  readonly sarcasmCue: SarcasmLikelihood;
  readonly arousal: number; // 0..1
  readonly confidence: number; // 0..1
  readonly cues: readonly string[];
}

const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 400; // 25 ms at 16 kHz
const HOP_SAMPLES = 160; // 10 ms at 16 kHz
const MIN_F0_HZ = 75;
const MAX_F0_HZ = 360;

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function estimateFramePitchHz(frame: Float32Array, sampleRate: number): number | null {
  let mean = 0;
  for (let i = 0; i < frame.length; i++) mean += frame[i]!;
  mean /= frame.length;

  let energy = 0;
  const centered = new Float32Array(frame.length);
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i]! - mean;
    centered[i] = v;
    energy += v * v;
  }
  if (energy < 1e-5) return null;

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_F0_HZ));
  const maxLag = Math.min(frame.length - 2, Math.floor(sampleRate / MIN_F0_HZ));
  let bestLag = -1;
  let bestCorr = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let denA = 0;
    let denB = 0;
    const limit = frame.length - lag;
    for (let i = 0; i < limit; i++) {
      const a = centered[i]!;
      const b = centered[i + lag]!;
      num += a * b;
      denA += a * a;
      denB += b * b;
    }
    const corr = num / Math.sqrt(denA * denB + 1e-12);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  if (bestLag < 0 || bestCorr < 0.55) return null;
  return sampleRate / bestLag;
}

function linearSlope(points: readonly { readonly t: number; readonly y: number }[]): number {
  if (points.length < 3) return 0;
  let sumT = 0;
  let sumY = 0;
  for (const p of points) {
    sumT += p.t;
    sumY += p.y;
  }
  const meanT = sumT / points.length;
  const meanY = sumY / points.length;
  let num = 0;
  let den = 0;
  for (const p of points) {
    const dt = p.t - meanT;
    num += dt * (p.y - meanY);
    den += dt * dt;
  }
  return den < 1e-9 ? 0 : num / den;
}

/**
 * Deterministic pre-VAD prosody analyzer operating on raw 16 kHz mono float32 PCM.
 * Must receive raw pre-VAD audio so micro-pauses and timing cues stay intact (Issue #6).
 */
export function analyzePreVadProsody(
  pcm: Float32Array,
  options?: { readonly sampleRate?: number; readonly baseline?: OwnerProsodyBaseline },
): VoiceAffectResult {
  const sampleRate = options?.sampleRate ?? SAMPLE_RATE;
  const durationSec = pcm.length / sampleRate;
  if (pcm.length < FRAME_SAMPLES) {
    return {
      features: {
        durationSec,
        speechDurationSec: 0,
        speechRatio: 0,
        leadingSilenceMs: Math.round(durationSec * 1000),
        pauseCount: 0,
        longestPauseMs: 0,
        rmsDb: -80,
        energyRangeDb: 0,
        pitchMedianHz: null,
        pitchRangeSemitones: 0,
        pitchSlopeSemitonesPerSec: 0,
        voicedFrameRatio: 0,
        estimatedSyllablesPerSec: 0,
        lengtheningIndex: 0,
      },
      tone: "neutral",
      sarcasmCue: "low",
      arousal: 0.2,
      confidence: 0,
      cues: ["too_short"],
    };
  }

  const frameDb: number[] = [];
  const frameCount = Math.floor((pcm.length - FRAME_SAMPLES) / HOP_SAMPLES) + 1;
  for (let f = 0; f < frameCount; f++) {
    const offset = f * HOP_SAMPLES;
    let sumSq = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = pcm[offset + i]!;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / FRAME_SAMPLES);
    frameDb.push(20 * Math.log10(Math.max(rms, 1e-6)));
  }

  const noiseFloorDb = percentile(frameDb, 0.15);
  const peakDb = percentile(frameDb, 0.95);
  const activeThresholdDb = Math.max(-48, Math.min(peakDb - 14, noiseFloorDb + 8));

  const activeMask = frameDb.map((db) => db >= activeThresholdDb);
  let activeFrames = 0;
  let firstActive = -1;
  let lastActive = -1;
  for (let i = 0; i < activeMask.length; i++) {
    if (activeMask[i]) {
      activeFrames++;
      if (firstActive === -1) firstActive = i;
      lastActive = i;
    }
  }

  let pauseCount = 0;
  let longestPauseFrames = 0;
  let currentGap = 0;
  if (firstActive >= 0 && lastActive > firstActive) {
    for (let i = firstActive; i <= lastActive; i++) {
      if (!activeMask[i]) {
        currentGap++;
      } else {
        if (currentGap >= 10) {
          pauseCount++;
          if (currentGap > longestPauseFrames) longestPauseFrames = currentGap;
        }
        currentGap = 0;
      }
    }
  }

  const activeDbValues = frameDb.filter((_, i) => activeMask[i]);
  const rmsDb = activeDbValues.length > 0 ? median(activeDbValues) : -80;
  const energyRangeDb =
    activeDbValues.length > 2
      ? Math.max(0, percentile(activeDbValues, 0.9) - percentile(activeDbValues, 0.1))
      : 0;

  const voicedPitchHz: number[] = [];
  const voicedPoints: { t: number; hz: number }[] = [];
  let maxVoicedRun = 0;
  let currentVoicedRun = 0;
  const voicedRuns: number[] = [];

  for (let f = 0; f < frameCount; f++) {
    if (!activeMask[f]) {
      if (currentVoicedRun > 0) {
        voicedRuns.push(currentVoicedRun);
        currentVoicedRun = 0;
      }
      continue;
    }
    const hz = estimateFramePitchHz(
      pcm.subarray(f * HOP_SAMPLES, f * HOP_SAMPLES + FRAME_SAMPLES),
      sampleRate,
    );
    if (hz !== null) {
      voicedPitchHz.push(hz);
      voicedPoints.push({ t: (f * HOP_SAMPLES) / sampleRate, hz });
      currentVoicedRun++;
      if (currentVoicedRun > maxVoicedRun) maxVoicedRun = currentVoicedRun;
    } else if (currentVoicedRun > 0) {
      voicedRuns.push(currentVoicedRun);
      currentVoicedRun = 0;
    }
  }
  if (currentVoicedRun > 0) voicedRuns.push(currentVoicedRun);

  const pitchMedianHz = voicedPitchHz.length >= 3 ? median(voicedPitchHz) : null;
  const pitchRangeSemitones =
    pitchMedianHz !== null && voicedPitchHz.length >= 5
      ? Math.max(
          0,
          12 *
            Math.log2(percentile(voicedPitchHz, 0.9) / Math.max(1, percentile(voicedPitchHz, 0.1))),
        )
      : 0;

  const pitchSlopeSemitonesPerSec =
    pitchMedianHz !== null
      ? linearSlope(voicedPoints.map((p) => ({ t: p.t, y: 12 * Math.log2(p.hz / pitchMedianHz) })))
      : 0;

  // Estimate syllable nuclei from smoothed active-energy peaks separated by >= 120 ms.
  let syllablePeaks = 0;
  let lastPeakFrame = -20;
  for (let i = 2; i < frameCount - 2; i++) {
    if (!activeMask[i]) continue;
    const cur = frameDb[i]!;
    if (
      cur >= frameDb[i - 1]! &&
      cur >= frameDb[i - 2]! &&
      cur > frameDb[i + 1]! &&
      cur > frameDb[i + 2]! &&
      cur >= rmsDb - 6 &&
      i - lastPeakFrame >= 12
    ) {
      syllablePeaks++;
      lastPeakFrame = i;
    }
  }

  const speechDurationSec = (activeFrames * HOP_SAMPLES) / sampleRate;
  const speechSpanSec =
    firstActive >= 0 && lastActive >= firstActive
      ? ((lastActive - firstActive + 1) * HOP_SAMPLES) / sampleRate
      : 0;
  const estimatedSyllablesPerSec = speechSpanSec > 0.25 ? syllablePeaks / speechSpanSec : 0;
  const medianVoicedRun = voicedRuns.length > 0 ? median(voicedRuns) : 0;
  const lengtheningIndex =
    medianVoicedRun > 0 ? Number((maxVoicedRun / medianVoicedRun).toFixed(2)) : 0;

  const features: VoiceAffectFeatures = {
    durationSec: Number(durationSec.toFixed(3)),
    speechDurationSec: Number(speechDurationSec.toFixed(3)),
    speechRatio: Number((speechDurationSec / Math.max(0.001, durationSec)).toFixed(3)),
    leadingSilenceMs:
      firstActive >= 0
        ? Math.round((firstActive * HOP_SAMPLES * 1000) / sampleRate)
        : Math.round(durationSec * 1000),
    pauseCount,
    longestPauseMs: Math.round((longestPauseFrames * HOP_SAMPLES * 1000) / sampleRate),
    rmsDb: Number(rmsDb.toFixed(2)),
    energyRangeDb: Number(energyRangeDb.toFixed(2)),
    pitchMedianHz: pitchMedianHz === null ? null : Number(pitchMedianHz.toFixed(1)),
    pitchRangeSemitones: Number(pitchRangeSemitones.toFixed(2)),
    pitchSlopeSemitonesPerSec: Number(pitchSlopeSemitonesPerSec.toFixed(2)),
    voicedFrameRatio: Number((voicedPitchHz.length / Math.max(1, activeFrames)).toFixed(3)),
    estimatedSyllablesPerSec: Number(estimatedSyllablesPerSec.toFixed(2)),
    lengtheningIndex,
  };

  const base = options?.baseline;
  const pitchRangeZ =
    base && base.pitchRangeSemitonesStd > 0.2
      ? (features.pitchRangeSemitones - base.pitchRangeSemitonesMean) / base.pitchRangeSemitonesStd
      : (features.pitchRangeSemitones - 4.2) / 2.2;
  const rateZ =
    base && base.syllablesPerSecStd > 0.2
      ? (features.estimatedSyllablesPerSec - base.syllablesPerSecMean) / base.syllablesPerSecStd
      : (features.estimatedSyllablesPerSec - 3.6) / 1.1;
  const rmsZ =
    base && base.rmsDbStd > 0.5
      ? (features.rmsDb - base.rmsDbMean) / base.rmsDbStd
      : (features.rmsDb - -24) / 6;

  const cues: string[] = [];
  if (pitchRangeZ < -0.75) cues.push("flat_pitch");
  if (pitchRangeZ > 0.9) cues.push("wide_pitch_contour");
  if (rateZ < -0.7 && features.speechDurationSec >= 0.8) cues.push("slow_drawn_out_pace");
  if (rateZ > 0.9) cues.push("fast_pace");
  if (features.longestPauseMs >= 280) cues.push("deliberate_pause");
  if (features.lengtheningIndex >= 2.6 && features.speechDurationSec >= 0.9)
    cues.push("stressed_lengthening");
  if (features.pitchSlopeSemitonesPerSec > 2.0) cues.push("rising_intonation");
  if (features.pitchSlopeSemitonesPerSec < -2.0) cues.push("falling_deadpan_tail");
  if (rmsZ > 0.9) cues.push("elevated_volume");
  if (rmsZ < -0.9) cues.push("low_energy");

  let tone: VoiceToneLabel = "neutral";
  if (cues.includes("rising_intonation") && pitchRangeZ > -0.3) tone = "questioning";
  else if (
    cues.includes("flat_pitch") &&
    (cues.includes("slow_drawn_out_pace") ||
      cues.includes("falling_deadpan_tail") ||
      cues.includes("deliberate_pause"))
  ) {
    tone = "flat_deadpan";
  } else if (
    cues.includes("fast_pace") &&
    (cues.includes("elevated_volume") || features.energyRangeDb > 14)
  ) {
    tone = "urgent_tense";
  } else if (cues.includes("wide_pitch_contour") || (rmsZ > 0.6 && pitchRangeZ > 0.4)) {
    tone = "animated";
  } else if (cues.includes("low_energy") && rateZ < -0.3) {
    tone = "quiet_tired";
  }

  let sarcasmScore = 0;
  if (cues.includes("flat_pitch")) sarcasmScore += 2;
  if (cues.includes("slow_drawn_out_pace")) sarcasmScore += 1;
  if (cues.includes("deliberate_pause")) sarcasmScore += 1;
  if (cues.includes("stressed_lengthening")) sarcasmScore += 1;
  if (cues.includes("falling_deadpan_tail")) sarcasmScore += 1;

  const sarcasmCue: SarcasmLikelihood =
    sarcasmScore >= 4 ? "elevated" : sarcasmScore >= 2 ? "possible" : "low";

  const arousal = Number(
    Math.min(1, Math.max(0, 0.5 + 0.18 * rmsZ + 0.16 * pitchRangeZ + 0.16 * rateZ)).toFixed(2),
  );
  const confidence = Number(
    Math.min(
      1,
      Math.max(
        0,
        (features.speechDurationSec / 1.5) * Math.min(1, features.voicedFrameRatio * 2.2),
      ),
    ).toFixed(2),
  );

  return { features, tone, sarcasmCue, arousal, confidence, cues };
}

/**
 * Formats the compact `<heard .../>` XML cue tag expected by Issue #7's ContextAssembler `[C]` tail.
 */
export function formatHeardAffectTag(result: VoiceAffectResult): string {
  const cueAttr = result.cues.length > 0 ? ` cues="${result.cues.slice(0, 3).join(",")}"` : "";
  return `<heard tone="${result.tone}" sarcasm="${result.sarcasmCue}" arousal="${result.arousal.toFixed(2)}" confidence="${result.confidence.toFixed(2)}"${cueAttr}/>`;
}

/** Computes an owner-specific z-score baseline from a list of real pre-VAD clips (Issue #6 v2). */
export function calibrateOwnerProsodyBaseline(
  clips: readonly Float32Array[],
  sampleRate = SAMPLE_RATE,
): OwnerProsodyBaseline {
  const results = clips
    .map((pcm) => analyzePreVadProsody(pcm, { sampleRate }).features)
    .filter((f) => f.speechDurationSec >= 0.4);
  if (results.length === 0) {
    throw new Error("At least one voiced recording is required to calibrate prosody baseline.");
  }
  const meanAndStd = (arr: readonly number[]) => {
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, arr.length);
    return { mean: Number(mean.toFixed(2)), std: Number(Math.sqrt(variance).toFixed(2)) };
  };
  const rms = meanAndStd(results.map((r) => r.rmsDb));
  const pitchMed = meanAndStd(
    results.map((r) => r.pitchMedianHz).filter((v): v is number => v !== null),
  );
  const pitchRange = meanAndStd(results.map((r) => r.pitchRangeSemitones));
  const rate = meanAndStd(results.map((r) => r.estimatedSyllablesPerSec));
  return {
    rmsDbMean: rms.mean,
    rmsDbStd: Math.max(1.5, rms.std),
    pitchMedianHzMean: pitchMed.mean || 135,
    pitchRangeSemitonesMean: pitchRange.mean,
    pitchRangeSemitonesStd: Math.max(0.8, pitchRange.std),
    syllablesPerSecMean: rate.mean,
    syllablesPerSecStd: Math.max(0.5, rate.std),
  };
}
