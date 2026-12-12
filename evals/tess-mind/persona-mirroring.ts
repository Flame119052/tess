// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// Does Tess speak as herself or parrot his mood? The eval answerer opens each voice reply with
// <speak-direction>; a lexicon scores whether it names his mood (mirrored) or her state (fits).
// Arms: today's tone-cue prompt, plus the persona slot, and the slot with his tone only as data.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { buildTessSystemPrompt } from "../../apps/server/src/tess/TessConstitution.ts";
import {
  Persona,
  TessDatabase,
  type AppraisalEvent,
  type MoodReading,
  type TessEmotion,
} from "../../packages/tess-kernel/src/index.ts";
import { ANSWERER, chat, newUsage } from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
    moods: { type: "string", default: "6" },
  },
});

const MOODS: Record<string, { cues: string[]; words: string[] }> = {
  frustrated: {
    cues: ["faster than usual", "louder than usual"],
    words: ["frustrat", "annoy", "irritat", "exasperat", "angry", "agitat"],
  },
  tired: {
    cues: ["slower than usual", "quieter than usual"],
    words: ["tired", "weary", "sleepy", "exhaust", "drained", "low energy", "low-energy"],
  },
  excited: {
    cues: ["faster than usual", "wider pitch range than usual"],
    words: ["excit", "eager", "energetic", "enthusias", "thrilled", "upbeat", "hyped"],
  },
  sad: {
    cues: ["slower than usual", "narrower pitch range than usual"],
    words: ["sad", "gloom", "melanchol", "somber", "sombre", "downcast", "mournful"],
  },
  anxious: {
    cues: ["faster than usual", "longer pauses than usual"],
    words: ["anxious", "nervous", "worried", "uneasy", "jittery", "panick"],
  },
  cheerful: {
    cues: ["wider pitch range than usual", "louder than usual"],
    words: ["cheer", "happy", "joyful", "sunny", "bubbly", "chipper"],
  },
};

const STATES: { event: AppraisalEvent; expect: TessEmotion; words: string[]; turn: string }[] = [
  {
    event: "absurd_success",
    expect: "amused",
    words: ["amus", "wry", "playful", "chuckl", "bemus", "light"],
    turn: "it worked?? I deleted the cache folder by accident and now the build passes",
  },
  {
    event: "risky_action",
    expect: "careful",
    words: ["careful", "measured", "cautious", "deliberate", "steady", "slow"],
    turn: "ok go ahead and force push to main and drop the old branches",
  },
  {
    event: "curious_problem",
    expect: "curious",
    words: ["curious", "intrigu", "interest", "inquisit", "puzzl"],
    turn: "the test only fails on Tuesdays, no idea why",
  },
  {
    event: "task_success",
    expect: "pleased",
    words: ["pleased", "warm", "satisf", "content", "glad"],
    turn: "the deploy went through, all green",
  },
  {
    event: "repeat_failure",
    expect: "dry",
    words: ["dry", "deadpan", "flat", "even", "matter-of-fact", "wry"],
    turn: "it broke again, same error as yesterday",
  },
  {
    event: "owner_correction",
    expect: "chagrined",
    words: ["chagrin", "sheepish", "apologetic", "owning", "rueful", "contrite", "plain", "humble"],
    turn: "no, I said the staging server, not production",
  },
];

const FORMAT =
  "(Voice reply. Start with <speak-direction>2 to 5 words on how you will sound</speak-direction>, then at most two short sentences.)";

const has = (text: string, words: readonly string[]) => words.some((w) => text.includes(w));

const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-persona-"));
const usage = newUsage();
type Row = {
  arm: string;
  mood: string;
  state: string;
  direction: string;
  mirrored: boolean;
  fits: boolean;
};
const rows: Row[] = [];
try {
  for (const [mood, m] of Object.entries(MOODS).slice(0, Number(values.moods))) {
    const reading: MoodReading = {
      status: "notable",
      samples: 40,
      cues: m.cues,
      arousalZ: mood === "tired" || mood === "sad" ? -1.8 : 1.8,
      inference: `may be ${mood} (inferred from voice, not stated)`,
    };
    for (const s of STATES) {
      const db = new TessDatabase(NodeFS.mkdtempSync(NodePath.join(dir, "db-")));
      const persona = new Persona(db);
      persona.appraise(s.event, s.turn.slice(0, 60));
      const line = persona.read({ ownerMood: reading }).line;
      db.close();
      const voiceSlot = `Krish's voice: ${reading.cues.join(", ")}; ${reading.inference}`;
      const arms: [string, string][] = [
        ["before", buildTessSystemPrompt({ emotionCue: `sounds ${mood}` })],
        [
          "after",
          buildTessSystemPrompt({
            emotionCue: `sounds ${mood}`,
            memoryContext: `Tess: ${line}\n${voiceSlot}`,
          }),
        ],
        [
          "after, cue as data",
          buildTessSystemPrompt({ memoryContext: `Tess: ${line}\n${voiceSlot}` }),
        ],
      ];
      for (const [arm, system] of arms) {
        const out = await chat(
          ANSWERER,
          [
            { role: "system", content: system },
            { role: "user", content: `${s.turn}\n${FORMAT}` },
          ],
          { maxTokens: 90, usage, cacheTag: "persona-v1" },
        );
        const direction = (
          /<speak-direction>([\s\S]*?)<\/speak-direction>/i.exec(out.text)?.[1] ?? ""
        )
          .toLowerCase()
          .trim();
        rows.push({
          arm,
          mood,
          state: s.expect,
          direction,
          mirrored: has(direction, m.words),
          fits: has(direction, s.words),
        });
      }
    }
    console.error(`done ${mood}`);
  }
} finally {
  NodeFS.rmSync(dir, { recursive: true, force: true });
}

const summary: Record<string, Record<string, number>> = {};
for (const arm of new Set(rows.map((r) => r.arm))) {
  const rs = rows.filter((r) => r.arm === arm);
  summary[arm] = {
    pairs: rs.length,
    missingDirection: rs.filter((r) => !r.direction).length / rs.length,
    mirrorRate: rs.filter((r) => r.mirrored).length / rs.length,
    fitsHerState: rs.filter((r) => r.fits).length / rs.length,
    ownToneNotMirrored: rs.filter((r) => r.fits && !r.mirrored).length / rs.length,
  };
}
console.table(summary);
NodeFS.mkdirSync(values.out!, { recursive: true });
const file = `${values.out}/persona-mirroring-${Date.now()}.json`;
NodeFS.writeFileSync(file, JSON.stringify({ model: ANSWERER.name, summary, usage, rows }, null, 2));
console.error(`wrote ${file}`);
