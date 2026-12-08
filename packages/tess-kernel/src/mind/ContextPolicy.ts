import type { ContextSource } from "../context/ContextAssembler.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";

/** Slots the policy may inject automatically. Everything else is pulled on demand through tools. */
export const CONTEXT_SLOTS = [
  "now",
  "tess_state",
  "scene",
  "owner_mood",
  "profile",
  "preferences",
  "session_summary",
  "memories",
  "graph",
  "skills",
  "dream_briefing",
  "project_memory",
  "pending_notifications",
] as const;
export type ContextSlot = (typeof CONTEXT_SLOTS)[number];

export type ContextMode = "voice" | "chat" | "briefing";

/** When a slot is allowed to fire. */
export type SlotTrigger =
  | "every_turn"
  | "session_start"
  | "relevant" // only when an item clears the relevance threshold for this turn's query
  | "notable"; // only when the source flags itself as notable (e.g. mood differs from baseline)

export interface SlotKnobs {
  readonly enabled: boolean;
  readonly trigger: SlotTrigger;
  readonly voiceBytes: number;
  readonly textBytes: number;
  readonly minRelevance: number;
  readonly halfLifeHours: number;
  readonly priority: number;
  readonly maxItems: number;
  /** Per-item byte cap, so a slot can hold several short snippets (0: one item may fill it). */
  readonly voiceItemBytes: number;
  readonly textItemBytes: number;
}

export interface ContextPolicyKnobs {
  readonly slots: Readonly<Record<ContextSlot, SlotKnobs>>;
  readonly voiceTotalBytes: number;
  readonly textTotalBytes: number;
  /** Word-trigram containment above which an item counts as already in the window. */
  readonly dedupThreshold: number;
}

const slot = (k: Partial<SlotKnobs> & Pick<SlotKnobs, "trigger" | "priority">): SlotKnobs => ({
  enabled: true,
  voiceBytes: 80,
  textBytes: 240,
  minRelevance: 0,
  halfLifeHours: 0,
  maxItems: 1,
  voiceItemBytes: 0,
  textItemBytes: 0,
  ...k,
});

export const DEFAULT_CONTEXT_POLICY: ContextPolicyKnobs = {
  slots: {
    now: slot({
      trigger: "every_turn",
      priority: 100,
      voiceBytes: 100,
      textBytes: 220,
      halfLifeHours: 0.25,
    }),
    tess_state: slot({ trigger: "every_turn", priority: 97, voiceBytes: 90, textBytes: 140 }),
    // The voice stack's short scene summary inside the 640 B budget. Its bytes are held back from
    // the other slots even while nothing fills it, so a scene can never arrive with nowhere to go.
    scene: slot({
      trigger: "every_turn",
      priority: 95,
      voiceBytes: 100,
      textBytes: 0,
      maxItems: 1,
    }),
    pending_notifications: slot({
      trigger: "notable",
      priority: 96,
      voiceBytes: 100,
      textBytes: 240,
      minRelevance: 0.7,
      halfLifeHours: 24,
      maxItems: 2,
    }),
    // His stated likes, dislikes and constraints that bear on this turn even when it never names
    // them. Placed before memories, so it holds its bytes within the voice total.
    preferences: slot({
      trigger: "relevant",
      priority: 92,
      voiceBytes: 150,
      textBytes: 480,
      voiceItemBytes: 140,
      textItemBytes: 240,
      minRelevance: 0.55,
      maxItems: 3,
    }),
    profile: slot({ trigger: "every_turn", priority: 90, voiceBytes: 120, textBytes: 420 }),
    session_summary: slot({
      trigger: "session_start",
      priority: 88,
      voiceBytes: 120,
      textBytes: 320,
      halfLifeHours: 72,
    }),
    owner_mood: slot({
      trigger: "notable",
      priority: 86,
      voiceBytes: 70,
      textBytes: 120,
      halfLifeHours: 0.17,
    }),
    // Several short snippets beat one long one: tuned on the real-thread dev split. Text gets room
    // for eight of them out of the 2,400 B total now that selection decides how many earn a place;
    // voice keeps its 240 B, because its first word is the tightest budget of all.
    memories: slot({
      trigger: "relevant",
      priority: 84,
      voiceBytes: 240,
      textBytes: 1500,
      voiceItemBytes: 75,
      textItemBytes: 150,
      minRelevance: 0.5,
      halfLifeHours: 24 * 180,
      maxItems: 8,
    }),
    project_memory: slot({
      trigger: "relevant",
      priority: 82,
      voiceBytes: 120,
      textBytes: 600,
      minRelevance: 0.55,
      maxItems: 2,
    }),
    graph: slot({
      trigger: "relevant",
      priority: 75,
      voiceBytes: 80,
      textBytes: 260,
      minRelevance: 0.5,
      maxItems: 4,
    }),
    skills: slot({
      trigger: "relevant",
      priority: 70,
      voiceBytes: 0,
      textBytes: 260,
      minRelevance: 0.5,
      maxItems: 1,
    }),
    dream_briefing: slot({
      trigger: "session_start",
      priority: 65,
      voiceBytes: 100,
      textBytes: 300,
      halfLifeHours: 36,
    }),
  },
  // Reconciled voice/text totals: 640 B voice (~160 tokens max; typical turn ~350-450 B) leaves room
  // for now + tess_state + profile + preferences + 1-2 short memories without starving recall.
  voiceTotalBytes: 640,
  textTotalBytes: 2400,
  dedupThreshold: 0.6,
};

export interface ContextCandidate {
  readonly slot: ContextSlot;
  readonly id: string;
  readonly text: string;
  readonly subject: MemorySubject | "system";
  /** 0..1 relevance to this turn; required for "relevant" slots. */
  readonly relevance?: number;
  /** The retriever's order within the slot; when set it outranks relevance, which stays the gate. */
  readonly rank?: number;
  readonly observedAt?: number;
  readonly notable?: boolean;
  readonly sourceIds?: readonly string[];
}

export interface ContextDecision {
  readonly slot: ContextSlot;
  readonly id: string;
  readonly included: boolean;
  readonly reason:
    | "included"
    | "slot_disabled"
    | "not_triggered"
    | "wrong_subject"
    | "below_relevance"
    | "stale"
    | "superseded"
    | "duplicate_of_window"
    | "duplicate_of_selected"
    | "over_item_cap"
    | "over_budget";
  readonly bytes: number;
}

export interface ContextPlan {
  readonly sources: readonly ContextSource[];
  readonly decisions: readonly ContextDecision[];
  readonly bytes: number;
  readonly includedIds: readonly string[];
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
const STOP = new Set(
  "the and for are was were you your his her him she they them their our this that with from what when where which who whom how why does did done have has had not but can could would should will about into onto than then there here just also any all some been being its it's i'm me my mine get got let let's tell know remember please these those".split(
    " ",
  ),
);
/** Crude suffix folding so "lives"/"live" and "moved"/"move" meet; not a real stemmer. */
const stem = (w: string) => {
  let s = w;
  const ordinal = /^(\d+)(?:st|nd|rd|th)$/.exec(s);
  if (ordinal) return ordinal[1]!;
  if (s.length > 4 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 3 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  return s.length > 3 && s.endsWith("e") ? s.slice(0, -1) : s;
};
/** Distinct, stemmed lowercase meaning tokens; ordinals and two-to-three-digit numbers count. */
export function contentWords(text: string): Set<string> {
  return new Set(
    words(text)
      .filter((w) => {
        if (/^\d+(?:st|nd|rd|th)$/.test(w)) return true;
        if (/^\d+$/.test(w)) return w.length >= 2 && w.length <= 3;
        return w.length >= 3 && !STOP.has(w);
      })
      .map(stem),
  );
}

export const trigrams = (text: string) => {
  const w = words(text);
  const out = new Set<string>();
  if (w.length < 3) {
    if (w.length) out.add(w.join(" "));
    return out;
  }
  for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return out;
};
/** How much of `item` already appears in `window` (0..1). */
export function containment(item: string, window: ReadonlySet<string>) {
  const grams = trigrams(item);
  if (grams.size === 0) return 0;
  let hit = 0;
  for (const g of grams) if (window.has(g)) hit++;
  return hit / grams.size;
}

const clampKnob = (n: number, lo: number, hi: number) =>
  Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo;

/** Clamps tuned knobs into safe ranges so no proposal can blow the voice budget or disable gating. */
// Floors no tuned policy may go below: stated preferences always keep a slot.
const FLOORS: Partial<Record<ContextSlot, Partial<SlotKnobs>>> = {
  preferences: {
    voiceBytes: 100,
    textBytes: 240,
    maxItems: 1,
    voiceItemBytes: 80,
    textItemBytes: 120,
  },
};
const CEILINGS: Partial<Record<ContextSlot, Partial<SlotKnobs>>> = {
  preferences: { minRelevance: 0.8 },
};

export function sanitizeContextPolicy(knobs: ContextPolicyKnobs): ContextPolicyKnobs {
  return {
    voiceTotalBytes: clampKnob(knobs.voiceTotalBytes, 200, 900),
    textTotalBytes: clampKnob(knobs.textTotalBytes, 600, 6000),
    dedupThreshold: clampKnob(knobs.dedupThreshold, 0.3, 0.95),
    slots: Object.fromEntries(
      CONTEXT_SLOTS.map((name) => {
        const s = knobs.slots[name] ?? DEFAULT_CONTEXT_POLICY.slots[name];
        const lo = FLOORS[name] ?? {};
        const hi = CEILINGS[name] ?? {};
        return [
          name,
          {
            enabled: FLOORS[name] ? true : s.enabled,
            trigger: FLOORS[name] ? DEFAULT_CONTEXT_POLICY.slots[name].trigger : s.trigger,
            voiceBytes: clampKnob(s.voiceBytes, lo.voiceBytes ?? 0, 400),
            textBytes: clampKnob(s.textBytes, lo.textBytes ?? 0, 1500),
            minRelevance: clampKnob(s.minRelevance, 0, hi.minRelevance ?? 0.95),
            halfLifeHours: clampKnob(s.halfLifeHours, 0, 24 * 365),
            priority: clampKnob(s.priority, 0, 100),
            maxItems: Math.round(clampKnob(s.maxItems, lo.maxItems ?? 0, 8)),
            voiceItemBytes: clampKnob(s.voiceItemBytes ?? 0, lo.voiceItemBytes ?? 0, 400),
            textItemBytes: clampKnob(s.textItemBytes ?? 0, lo.textItemBytes ?? 0, 1500),
          },
        ];
      }),
    ) as Record<ContextSlot, SlotKnobs>,
  };
}

/**
 * Decides what enters Tess's context window this turn. It never injects another subject's
 * items into a turn, drops what the window already holds, applies per-slot triggers, relevance
 * floors, staleness and byte budgets, and explains every decision. Its output is handed to the
 * kernel's ContextAssembler as `sources`; it does not assemble prompts itself.
 */
/** Retrieved memories as context candidates, each trimmed to its slot's per-item budget. */
export function memoryCandidates(input: {
  readonly memories: readonly {
    readonly id: string;
    readonly text: string;
    readonly relevance: number;
    readonly created: number;
    readonly eventAt: number | null;
  }[];
  readonly query: string;
  readonly mode: ContextMode;
  readonly knobs: ContextPolicyKnobs;
  readonly subject: MemorySubject;
}): ContextCandidate[] {
  const slot = input.knobs.slots.memories;
  const voice = input.mode === "voice";
  const whole = (voice ? slot.voiceBytes : slot.textBytes) - 10;
  const item = voice ? slot.voiceItemBytes : slot.textItemBytes;
  const bytes = Math.max(60, item > 0 ? Math.min(item, whole) : whole);
  return input.memories.map((m, rank) => ({
    slot: "memories",
    id: m.id,
    rank,
    text: snippet(m.text, input.query, bytes),
    subject: input.subject,
    relevance: m.relevance,
    observedAt: m.eventAt ?? m.created,
  }));
}

/** Stated preferences as context candidates, trimmed to the slot's per-item budget. */
export function preferenceCandidates(input: {
  readonly preferences: readonly {
    readonly id: string;
    readonly statement: string;
    readonly relevance: number;
    readonly evidence: readonly string[];
  }[];
  readonly query: string;
  readonly mode: ContextMode;
  readonly knobs: ContextPolicyKnobs;
  readonly subject: MemorySubject;
}): ContextCandidate[] {
  const slot = input.knobs.slots.preferences;
  const voice = input.mode === "voice";
  const whole = (voice ? slot.voiceBytes : slot.textBytes) - 24;
  const item = voice ? slot.voiceItemBytes : slot.textItemBytes;
  const bytes = Math.max(60, item > 0 ? Math.min(item, whole) : whole);
  return input.preferences.map((p, rank) => ({
    slot: "preferences",
    id: p.id,
    rank,
    text: snippet(p.statement, input.query, bytes),
    subject: input.subject,
    relevance: p.relevance,
    sourceIds: p.evidence,
  }));
}

/**
 * The part of a long memory that answers the query, within `maxBytes`: the sentence covering the
 * most query words, cut to a word window around its first match. Short texts pass through.
 */
export function snippet(text: string, query: string, maxBytes: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(flat) <= maxBytes) return flat;
  const q = contentWords(query);
  const words = flat
    .replace(/\b(\d{1,3})\.\s+/g, "$1\u0001 ")
    .split(" ")
    .filter(Boolean)
    .map((w) => w.replaceAll("\u0001", "."));
  const width = Math.max(12, Math.min(40, Math.floor(maxBytes / 5)));
  const weight = (w: string) => (/^\d+$/.test(w) ? 3 : 1);
  let start = 0;
  let best = -1;
  for (let at = 0; at < words.length; at++) {
    const seen = new Set<string>();
    let score = 0;
    for (const word of words.slice(at, at + width))
      for (const content of contentWords(word))
        if (q.has(content) && !seen.has(content)) {
          seen.add(content);
          score += weight(content);
        }
    if (score > best) {
      best = score;
      start = at;
    }
  }
  let anchor = -1;
  let anchorWeight = -1;
  for (let at = start; at < Math.min(words.length, start + width); at++)
    for (const content of contentWords(words[at]!))
      if (q.has(content) && weight(content) > anchorWeight) {
        anchor = at;
        anchorWeight = weight(content);
      }
  if (anchor >= 0) start = Math.max(0, anchor - 3);
  let out = words.slice(start, start + width).join(" ");
  const reserve = start > 0 ? 6 : 3;
  while (Buffer.byteLength(out) > maxBytes - reserve && out.includes(" "))
    out = out.slice(0, out.lastIndexOf(" "));
  if (Buffer.byteLength(out) > maxBytes - reserve) {
    const bytes = Buffer.from(out).subarray(0, Math.max(0, maxBytes - reserve));
    out = bytes.toString().replace(/\uFFFD+$/u, "");
  }
  return `${start > 0 ? "…" : ""}${out}…`;
}

const SUPERSEDE_GAP_MS = 7 * 86_400_000;

export function planContext(input: {
  readonly mode: ContextMode;
  readonly turnSubject: MemorySubject;
  readonly isSessionStart: boolean;
  readonly windowText: string;
  readonly candidates: readonly ContextCandidate[];
  readonly knobs?: ContextPolicyKnobs;
  readonly now: number;
}): ContextPlan {
  const knobs = sanitizeContextPolicy(input.knobs ?? DEFAULT_CONTEXT_POLICY);
  const voice = input.mode === "voice";
  const total = voice ? knobs.voiceTotalBytes : knobs.textTotalBytes;
  // The scene slot's bytes stay its own: another slot may not spend the room a scene summary will
  // need, so the total is never quietly overcommitted while the scene is still empty.
  const scene = knobs.slots.scene;
  const reserved = scene.enabled ? (voice ? scene.voiceBytes : scene.textBytes) : 0;
  const windowGrams = trigrams(input.windowText);
  const selectedGrams = new Set<string>();
  const decisions: ContextDecision[] = [];
  const bySlot = new Map<ContextSlot, { lines: string[]; ids: string[]; bytes: number }>();

  const ordered = input.candidates
    .map((c, index) => ({ c, index }))
    .toSorted(
      (a, b) =>
        knobs.slots[b.c.slot].priority - knobs.slots[a.c.slot].priority ||
        (a.c.rank ?? Infinity) - (b.c.rank ?? Infinity) ||
        (b.c.relevance ?? 0) - (a.c.relevance ?? 0) ||
        a.index - b.index,
    );
  // A newer statement that mostly restates an older one on the same topic replaces it.
  const superseded = new Set<string>();
  const dated = input.candidates.filter(
    (c) => knobs.slots[c.slot].trigger === "relevant" && c.observedAt !== undefined,
  );
  for (const older of dated) {
    const olderWords = contentWords(older.text);
    if (olderWords.size < 2) continue;
    for (const newer of dated) {
      if (newer === older || newer.slot !== older.slot) continue;
      if (newer.observedAt! - older.observedAt! < SUPERSEDE_GAP_MS) continue;
      const newerWords = contentWords(newer.text);
      const shared = [...olderWords].filter((w) => newerWords.has(w)).length;
      if (shared / olderWords.size >= 0.5) {
        superseded.add(older.id);
        break;
      }
    }
  }
  let used = 0;
  // A memory that an included item was derived from adds nothing but bytes.
  const coveredSources = new Set<string>();
  for (const { c } of ordered) {
    const s = knobs.slots[c.slot];
    const bytes = Buffer.byteLength(c.text);
    const decide = (reason: ContextDecision["reason"]) =>
      decisions.push({ slot: c.slot, id: c.id, included: reason === "included", reason, bytes });
    const slotBudget = voice ? s.voiceBytes : s.textBytes;
    if (!s.enabled || slotBudget <= 0 || s.maxItems === 0) {
      decide("slot_disabled");
      continue;
    }
    // Personal items only ever reach a turn by the same subject; unknown speakers get none.
    if (
      c.subject !== "system" &&
      (input.turnSubject === "unknown" || c.subject !== input.turnSubject)
    ) {
      decide("wrong_subject");
      continue;
    }
    if (
      (s.trigger === "session_start" && !input.isSessionStart) ||
      (s.trigger === "notable" && !c.notable)
    ) {
      decide("not_triggered");
      continue;
    }
    let relevance = c.relevance ?? (s.trigger === "relevant" ? 0 : 1);
    if (s.halfLifeHours > 0 && c.observedAt !== undefined) {
      const ageH = Math.max(0, input.now - c.observedAt) / 3_600_000;
      const decay = 0.5 ** (ageH / s.halfLifeHours);
      if (s.trigger !== "relevant" && decay < 0.25) {
        decide("stale");
        continue;
      }
      relevance *= 0.7 + 0.3 * decay;
    }
    if (superseded.has(c.id)) {
      decide("superseded");
      continue;
    }
    if (s.trigger === "relevant" && relevance < s.minRelevance) {
      decide("below_relevance");
      continue;
    }
    if (containment(c.text, windowGrams) >= knobs.dedupThreshold) {
      decide("duplicate_of_window");
      continue;
    }
    if (coveredSources.has(c.id) || containment(c.text, selectedGrams) >= knobs.dedupThreshold) {
      decide("duplicate_of_selected");
      continue;
    }
    const entry = bySlot.get(c.slot) ?? { lines: [], ids: [], bytes: 0 };
    if (entry.lines.length >= s.maxItems) {
      decide("over_item_cap");
      continue;
    }
    const lineBytes = bytes + (entry.lines.length ? 3 : 0);
    const label = entry.lines.length === 0 ? Buffer.byteLength(`${slotLabel(c.slot)}: `) + 1 : 0;
    const allowance = c.slot === "scene" ? total : total - reserved;
    if (entry.bytes + lineBytes > slotBudget || used + lineBytes + label > allowance) {
      decide("over_budget");
      continue;
    }
    entry.lines.push(c.text.replace(/\s+/g, " ").trim());
    entry.ids.push(c.id);
    entry.bytes += lineBytes;
    used += lineBytes + label;
    bySlot.set(c.slot, entry);
    for (const g of trigrams(c.text)) selectedGrams.add(g);
    if (c.slot === "preferences") for (const id of c.sourceIds ?? []) coveredSources.add(id);
    decide("included");
  }
  const sources: ContextSource[] = [...bySlot.entries()].map(([name, entry]) => ({
    name: slotLabel(name),
    text: entry.lines.join(" | "),
    priority: knobs.slots[name].priority,
    budget: (voice ? knobs.slots[name].voiceBytes : knobs.slots[name].textBytes) + 24,
  }));
  return {
    sources,
    decisions,
    bytes: used,
    includedIds: decisions.filter((d) => d.included).map((d) => d.id),
  };
}

export function slotLabel(slot: ContextSlot): string {
  switch (slot) {
    case "now":
      return "Now";
    case "tess_state":
      return "Tess";
    case "scene":
      return "Scene";
    case "owner_mood":
      return "Krish's voice";
    case "profile":
      return "About Krish";
    case "preferences":
      return "Krish's preferences";
    case "session_summary":
      return "Previous session";
    case "memories":
      return "Memory";
    case "graph":
      return "Known facts";
    case "skills":
      return "Skill";
    case "dream_briefing":
      return "Briefing";
    case "project_memory":
      return "Project memory";
    case "pending_notifications":
      return "Notifications";
  }
}
