import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { MoodReading } from "./MoodBaseline.ts";
import { ensureMindSchema } from "./schema.ts";

/** Things that happen in a conversation or task, appraised from Tess's own point of view. */
export const APPRAISAL_EVENTS = [
  "task_success",
  "task_failure",
  "absurd_success",
  "risky_action",
  "good_news",
  "bad_news",
  "owner_correction",
  "praise",
  "repeat_failure",
  "curious_problem",
] as const;
export type AppraisalEvent = (typeof APPRAISAL_EVENTS)[number];

export const TESS_EMOTIONS = [
  "amused",
  "pleased",
  "careful",
  "dry",
  "excited",
  "focused",
  "chagrined",
  "curious",
] as const;
export type TessEmotion = (typeof TESS_EMOTIONS)[number];

/** Her character: stable, not learned from him. */
export const TESS_CHARACTER =
  "Tess: dry wit, direct, warm underneath, unflappable; amused by absurd wins, careful around risk, owns her mistakes.";

// Appraisal table (OCC-style): what each event does to *her* state.
const APPRAISAL: Readonly<Record<AppraisalEvent, Partial<Record<TessEmotion, number>>>> = {
  task_success: { pleased: 0.5, focused: -0.2 },
  task_failure: { focused: 0.5, chagrined: 0.3 },
  absurd_success: { amused: 0.8, pleased: 0.3 },
  risky_action: { careful: 0.9, amused: -0.5, excited: -0.5 },
  good_news: { pleased: 0.6, excited: 0.4 },
  bad_news: { focused: 0.5, careful: 0.3, amused: -0.4 },
  owner_correction: { chagrined: 0.5, focused: 0.3, amused: -0.2 },
  praise: { pleased: 0.4, dry: 0.3 },
  repeat_failure: { dry: 0.6, focused: 0.4, chagrined: 0.2 },
  curious_problem: { curious: 0.7, focused: 0.3 },
};

const BASELINE: TessEmotion = "dry";
const HALF_LIFE_MS = 10 * 60_000;

const DIRECTION: Readonly<Record<TessEmotion, string>> = {
  amused: "a little amused, light, unhurried",
  pleased: "pleased, warm, normal pace",
  careful: "careful, measured, slower, clear pauses before the risky part",
  dry: "dry, deadpan, even pace",
  excited: "bright, a touch faster",
  focused: "focused, crisp, no flourish",
  chagrined: "owning it, plain, a short pause first",
  curious: "curious, engaged, slight lift",
};

export interface PersonaState {
  readonly intensities: Readonly<Partial<Record<TessEmotion, number>>>;
  readonly updated: number;
  readonly lastEvent: AppraisalEvent | null;
  readonly lastReason: string | null;
}

export interface PersonaReading {
  readonly emotion: TessEmotion;
  readonly intensity: number;
  readonly reason: string | null;
  /** Suggested `<speak-direction>` text from her state; the model may override it. */
  readonly direction: string;
  /** The context line given to the model. */
  readonly line: string;
}

/**
 * Tess's own inner state. It moves with what happens in the task and the conversation, decays
 * back to her dry baseline, and is never copied from his mood. His mood only limits how much
 * she projects (she reads the room); it never chooses which emotion she has.
 */
export class Persona {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  get expressiveness(): number {
    const r = this.#db.sql
      .prepare("SELECT value FROM mind_kv WHERE key='persona.expressiveness'")
      .get();
    const v = r ? Number(r.value) : 0.6;
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.6;
  }

  setExpressiveness(value: number) {
    const v = Math.max(0, Math.min(1, value));
    this.#db.sql
      .prepare(
        `INSERT INTO mind_kv(key,value,revision,updated) VALUES('persona.expressiveness',?,1,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=revision+1, updated=excluded.updated`,
      )
      .run(String(v), this.#db.now());
    return v;
  }

  state(now = this.#db.now()): PersonaState {
    const r = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key='persona.state'").get();
    const stored: PersonaState = r
      ? (JSON.parse(String(r.value)) as PersonaState)
      : { intensities: {}, updated: now, lastEvent: null, lastReason: null };
    const factor = 0.5 ** (Math.max(0, now - stored.updated) / HALF_LIFE_MS);
    return {
      ...stored,
      intensities: Object.fromEntries(
        Object.entries(stored.intensities).map(([k, v]) => [k, (v ?? 0) * factor]),
      ),
      updated: now,
    };
  }

  appraise(event: AppraisalEvent, reason: string, now = this.#db.now()): PersonaState {
    if (!(APPRAISAL_EVENTS as readonly string[]).includes(event))
      throw new Error("Unknown appraisal event.");
    const current = this.state(now);
    const next: Partial<Record<TessEmotion, number>> = { ...current.intensities };
    for (const [emotion, delta] of Object.entries(APPRAISAL[event]) as [TessEmotion, number][])
      next[emotion] = Math.max(0, Math.min(1, (next[emotion] ?? 0) + delta));
    const state: PersonaState = {
      intensities: next,
      updated: now,
      lastEvent: event,
      lastReason: reason.slice(0, 120),
    };
    this.#db.sql
      .prepare(
        `INSERT INTO mind_kv(key,value,revision,updated) VALUES('persona.state',?,1,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=revision+1, updated=excluded.updated`,
      )
      .run(JSON.stringify(state), now);
    return state;
  }

  read(
    input: { readonly ownerMood?: MoodReading | null; readonly now?: number } = {},
  ): PersonaReading {
    const state = this.state(input.now);
    let emotion: TessEmotion = BASELINE;
    let intensity = 0.3;
    for (const [k, v] of Object.entries(state.intensities) as [TessEmotion, number][])
      if (v > intensity) {
        emotion = k;
        intensity = v;
      }
    // Reading the room scales how much she shows, not what she feels.
    const roomCap =
      input.ownerMood?.arousalZ !== null &&
      input.ownerMood?.arousalZ !== undefined &&
      input.ownerMood.arousalZ < -1
        ? 0.6
        : 1;
    const shown = Math.min(intensity * (0.4 + this.expressiveness), roomCap);
    const strength = shown >= 0.7 ? "clearly" : shown >= 0.4 ? "somewhat" : "slightly";
    const reason = emotion === BASELINE && intensity <= 0.3 ? null : state.lastReason;
    const direction =
      shown < 0.25 ? DIRECTION.dry : `${strength} ${DIRECTION[emotion]}`.replace(/^slightly /, "");
    const mood =
      input.ownerMood && input.ownerMood.status === "notable"
        ? ` Krish sounds ${input.ownerMood.cues.join(", ")} (relative to his usual; inferred). Take it into account; do not mirror it.`
        : "";
    return {
      emotion,
      intensity: Number(shown.toFixed(2)),
      reason,
      direction,
      line: `Your state: ${strength} ${emotion}${reason ? ` (${reason})` : ""}. Speak as yourself.${mood}`,
    };
  }
}
