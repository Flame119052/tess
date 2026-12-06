import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema } from "./schema.ts";

/** Numeric prosody features the voice branch reports (VoiceAffectFeatures), any subset. */
export type ProsodyFeatures = Readonly<Record<string, number | null | undefined>>;

export interface VoiceAffectInput {
  readonly features: ProsodyFeatures;
  /** SenseVoice's label, if it ran. Compared to his own base rate, never read literally. */
  readonly senseVoiceEmotion?: string | null;
  readonly senseVoiceEvents?: readonly string[];
}

export interface MoodReading {
  readonly status: "insufficient-baseline" | "typical" | "notable";
  readonly samples: number;
  /** Plain descriptors relative to his own baseline, e.g. "slower than usual". */
  readonly cues: readonly string[];
  readonly arousalZ: number | null;
  /** One cautious inference, always worded as an inference. */
  readonly inference: string | null;
}

// Only these features carry stable meaning across his utterances.
const TRACKED: Readonly<Record<string, { readonly high: string; readonly low: string }>> = {
  estimatedSyllablesPerSec: { high: "faster than usual", low: "slower than usual" },
  rmsDb: { high: "louder than usual", low: "quieter than usual" },
  pitchMedianHz: { high: "higher-pitched than usual", low: "lower-pitched than usual" },
  pitchRangeSemitones: { high: "more animated than usual", low: "flatter than usual" },
  longestPauseMs: { high: "pausing more than usual", low: "pausing less than usual" },
  energyRangeDb: { high: "more emphatic than usual", low: "less emphatic than usual" },
};
export const MIN_BASELINE_SAMPLES = 8;
const NOTABLE_Z = 1.5;

/**
 * His emotional baseline: running mean/variance (Welford) of prosody features and SenseVoice
 * label rates per subject. A reading is only ever "relative to his usual"; generic emotion
 * labels are never treated as facts about him.
 */
export class MoodBaseline {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  #stat(subject: MemorySubject, feature: string) {
    const r = this.#db.sql
      .prepare("SELECT n, mean, m2 FROM mind_mood_baseline WHERE subject=? AND feature=?")
      .get(subject, feature);
    return r
      ? { n: Number(r.n), mean: Number(r.mean), m2: Number(r.m2) }
      : { n: 0, mean: 0, m2: 0 };
  }

  #update(subject: MemorySubject, feature: string, x: number) {
    const s = this.#stat(subject, feature);
    const n = s.n + 1;
    const delta = x - s.mean;
    const mean = s.mean + delta / n;
    const m2 = s.m2 + delta * (x - mean);
    this.#db.sql
      .prepare(
        `INSERT INTO mind_mood_baseline(subject,feature,n,mean,m2,updated) VALUES(?,?,?,?,?,?)
         ON CONFLICT(subject,feature) DO UPDATE SET n=excluded.n, mean=excluded.mean, m2=excluded.m2, updated=excluded.updated`,
      )
      .run(subject, feature, n, mean, m2, this.#db.now());
  }

  /** Reads an utterance against the baseline first, then folds it in. */
  observe(subject: MemorySubject, input: VoiceAffectInput): MoodReading {
    const reading = this.read(subject, input);
    for (const [feature, value] of Object.entries(input.features))
      if (feature in TRACKED && typeof value === "number" && Number.isFinite(value))
        this.#update(subject, feature, value);
    const label = input.senseVoiceEmotion?.toLowerCase().trim();
    if (label) {
      this.#update(subject, "sv:__total", 1);
      for (const known of this.#labels(subject))
        if (known !== label) this.#update(subject, `sv:${known}`, 0);
      this.#update(subject, `sv:${label}`, 1);
    }
    return reading;
  }

  #labels(subject: MemorySubject) {
    return this.#db.sql
      .prepare(
        "SELECT feature FROM mind_mood_baseline WHERE subject=? AND feature LIKE 'sv:%' AND feature<>'sv:__total'",
      )
      .all(subject)
      .map((r) => String(r.feature).slice(3));
  }

  read(subject: MemorySubject, input: VoiceAffectInput): MoodReading {
    const zs: { feature: string; z: number }[] = [];
    let samples = 0;
    for (const [feature, value] of Object.entries(input.features)) {
      if (!(feature in TRACKED) || typeof value !== "number" || !Number.isFinite(value)) continue;
      const s = this.#stat(subject, feature);
      samples = Math.max(samples, s.n);
      if (s.n < MIN_BASELINE_SAMPLES) continue;
      const sd = Math.sqrt(s.m2 / (s.n - 1));
      if (!(sd > 1e-6)) continue;
      zs.push({ feature, z: (value - s.mean) / sd });
    }
    if (samples < MIN_BASELINE_SAMPLES)
      return {
        status: "insufficient-baseline",
        samples,
        cues: [],
        arousalZ: null,
        inference: null,
      };
    const cues = zs
      .filter((z) => Math.abs(z.z) >= NOTABLE_Z)
      .toSorted((a, b) => Math.abs(b.z) - Math.abs(a.z))
      .slice(0, 3)
      .map((z) => (z.z > 0 ? TRACKED[z.feature]!.high : TRACKED[z.feature]!.low));
    const label = input.senseVoiceEmotion?.toLowerCase().trim();
    if (label) {
      const total = this.#stat(subject, "sv:__total").n;
      const rate = this.#stat(subject, `sv:${label}`).mean;
      // A label he triggers rarely is informative; one he triggers constantly is just his voice.
      if (total >= MIN_BASELINE_SAMPLES && rate < 0.2)
        cues.push(`SenseVoice heard "${label}", unusual for him`);
    }
    const arousalParts = zs.filter((z) =>
      ["estimatedSyllablesPerSec", "rmsDb", "pitchRangeSemitones", "energyRangeDb"].includes(
        z.feature,
      ),
    );
    const arousalZ = arousalParts.length
      ? arousalParts.reduce((s, z) => s + z.z, 0) / arousalParts.length
      : null;
    const inference =
      arousalZ === null || Math.abs(arousalZ) < 1
        ? null
        : arousalZ < 0
          ? "maybe lower energy than his usual (inferred from voice)"
          : "maybe more keyed-up than his usual (inferred from voice)";
    return {
      status: cues.length ? "notable" : "typical",
      samples,
      cues,
      arousalZ: arousalZ === null ? null : Number(arousalZ.toFixed(2)),
      inference,
    };
  }
}
