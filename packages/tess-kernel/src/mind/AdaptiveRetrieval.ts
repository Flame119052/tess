// @effect-diagnostics extendsNativeError:off nodeBuiltinImport:off - this standalone kernel package has no Effect runtime.
import * as NodeCrypto from "node:crypto";

import { contentWords, containment, trigrams, type ContextMode } from "./ContextPolicy.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { KnowledgeGraph } from "./KnowledgeGraph.ts";
import { queryTimeWindow, type TimeWindow } from "./TimeExpressions.ts";
import { ensureMindSchema } from "./schema.ts";

/**
 * How many memories a turn gets, and which. There is no fixed k: a wide pool is reranked, then
 * items are kept while they earn their bytes, so a turn may get zero memories and a rich turn may
 * get many. Voice stays narrow because its budget and its first word are the tightest.
 */
export interface SelectionSettings {
  /** How many candidates enter ranking. Text may use the wide pool that scored .800 on LoCoMo. */
  readonly poolSize: number;
  /** Hard ceiling per turn; the byte budget usually binds first. */
  readonly ceiling: number;
  /** Calibrated relevance an item must clear to be considered at all. */
  readonly relevanceFloor: number;
  /** Stop when the next item's marginal value (value × novelty) falls below this. */
  readonly marginalCutoff: number;
  /** Rerank weights: relevance, cross-encoder, word overlap, learned usefulness. */
  readonly relevanceWeight: number;
  readonly rerankWeight: number;
  readonly lexicalWeight: number;
  readonly usefulnessWeight: number;
  /** Resolve pronouns from recent turns and pull in the entities the graph links to. */
  readonly queryExpansion: boolean;
  readonly expandTurns: number;
  /** Containment at which two candidates are the same memory twice. */
  readonly dedupThreshold: number;
}

export const DEFAULT_SELECTION_SETTINGS: SelectionSettings = {
  // Tuned on the sealed real-thread dev split: a pool of 40 beat both the shipped 30 and the
  // LoCoMo 60, which is still the ceiling the settings may reach. Bytes cap what is injected.
  poolSize: 40,
  ceiling: 30,
  // The memories slot's own 0.50 floor binds first on real turns, so this sits at the same value.
  relevanceFloor: 0.5,
  marginalCutoff: 0.24,
  relevanceWeight: 0.5,
  rerankWeight: 0.35,
  lexicalWeight: 0.15,
  usefulnessWeight: 0.2,
  queryExpansion: true,
  expandTurns: 3,
  dedupThreshold: 0.6,
};

/** Voice keeps its own narrow pool: no reranker, 640 B, and the first word must not wait. */
export const selectionForMode = (
  mode: ContextMode,
  settings: SelectionSettings,
): SelectionSettings =>
  mode === "voice"
    ? {
        ...settings,
        poolSize: Math.min(settings.poolSize, 16),
        ceiling: Math.min(settings.ceiling, 4),
      }
    : settings;

/**
 * Selection is capped by the slot that will hold its output, so it never gathers items the plan
 * would only discard: planning cost stays linear in what actually enters the turn.
 */
export const selectionForSlot = (
  mode: ContextMode,
  settings: SelectionSettings,
  slotMaxItems: number,
): SelectionSettings => {
  const modeSelection = selectionForMode(mode, settings);
  return { ...modeSelection, ceiling: Math.max(0, Math.min(modeSelection.ceiling, slotMaxItems)) };
};

const clamp = (n: number, lo: number, hi: number) =>
  Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo;

export const sanitizeSelectionSettings = (s: SelectionSettings): SelectionSettings => {
  const order = [s.relevanceWeight, s.rerankWeight, s.lexicalWeight].map((w) =>
    clamp(Number(w) || 0, 0, 3),
  );
  const total = order.reduce((a, b) => a + b, 0);
  const share = (w: number) => (total > 0 ? w / total : 0);
  return {
    poolSize: Math.round(clamp(s.poolSize, 4, 200)),
    ceiling: Math.round(clamp(s.ceiling, 0, 60)),
    relevanceFloor: clamp(s.relevanceFloor, 0, 0.95),
    marginalCutoff: clamp(s.marginalCutoff, 0, 1),
    relevanceWeight: share(order[0]!),
    rerankWeight: share(order[1]!),
    lexicalWeight: share(order[2]!),
    usefulnessWeight: clamp(s.usefulnessWeight, 0, 0.6),
    queryExpansion: s.queryExpansion !== false,
    expandTurns: Math.round(clamp(s.expandTurns, 1, 8)),
    dedupThreshold: clamp(s.dedupThreshold, 0.3, 0.95),
  };
};

/** A query as retrieval should see it, after references and graph entities are resolved. */
export interface ResolvedQuery {
  /** What to retrieve with: the turn plus any borrowed context and entity names. */
  readonly text: string;
  /** Words borrowed from recent turns to resolve a pronoun or a fragment. */
  readonly borrowed: string;
  /** Names of entities the turn names, plus the entities they are linked to. */
  readonly entities: readonly string[];
  readonly window: TimeWindow | null;
}

const REFERENCE =
  /\b(it|its|it's|that|this|those|these|them|they|their|there|the same|that one|the one|again|also|and him|and her|he|she|him|her|his|hers)\b/i;

const US_STATES = [
  ["alabama", "al"],
  ["alaska", "ak"],
  ["arizona", "az"],
  ["arkansas", "ar"],
  ["california", "ca"],
  ["colorado", "co"],
  ["connecticut", "ct"],
  ["delaware", "de"],
  ["florida", "fl"],
  ["georgia", "ga"],
  ["hawaii", "hi"],
  ["idaho", "id"],
  ["illinois", "il"],
  ["indiana", "in"],
  ["iowa", "ia"],
  ["kansas", "ks"],
  ["kentucky", "ky"],
  ["louisiana", "la"],
  ["maine", "me"],
  ["maryland", "md"],
  ["massachusetts", "ma"],
  ["michigan", "mi"],
  ["minnesota", "mn"],
  ["mississippi", "ms"],
  ["missouri", "mo"],
  ["montana", "mt"],
  ["nebraska", "ne"],
  ["nevada", "nv"],
  ["new hampshire", "nh"],
  ["new jersey", "nj"],
  ["new mexico", "nm"],
  ["new york", "ny"],
  ["north carolina", "nc"],
  ["north dakota", "nd"],
  ["ohio", "oh"],
  ["oklahoma", "ok"],
  ["oregon", "or"],
  ["pennsylvania", "pa"],
  ["rhode island", "ri"],
  ["south carolina", "sc"],
  ["south dakota", "sd"],
  ["tennessee", "tn"],
  ["texas", "tx"],
  ["utah", "ut"],
  ["vermont", "vt"],
  ["virginia", "va"],
  ["washington", "wa"],
  ["west virginia", "wv"],
  ["wisconsin", "wi"],
  ["wyoming", "wy"],
] as const;
const STATE_DEMONYMS: Readonly<Record<string, string>> = {
  alaska: "alaskan",
  california: "californian",
  colorado: "coloradan",
  florida: "floridian",
  hawaii: "hawaiian",
  iowa: "iowan",
  kansas: "kansan",
  michigan: "michigander",
  minnesota: "minnesotan",
  nevada: "nevadan",
  "north carolina": "north carolinian",
  ohio: "ohioan",
  oklahoma: "oklahoman",
  oregon: "oregonian",
  pennsylvania: "pennsylvanian",
  "south carolina": "south carolinian",
  texas: "texan",
  utah: "utahn",
  washington: "washingtonian",
  wisconsin: "wisconsinite",
};
const AMBIGUOUS_STATE_ABBREVIATIONS = new Set([
  "in",
  "or",
  "me",
  "hi",
  "ok",
  "oh",
  "id",
  "de",
  "la",
  "ma",
  "pa",
  "md",
  "ms",
  "ar",
  "co",
  "ne",
  "ut",
  "va",
  "wv",
  "sc",
  "sd",
  "nd",
  "nm",
  "ny",
  "ri",
  "tn",
  "vt",
  "wi",
  "wy",
  "al",
  "az",
  "ga",
  "ia",
  "ks",
  "ky",
  "mi",
  "mn",
  "mo",
  "mt",
  "nc",
  "nh",
  "nj",
  "nv",
]);
const stateByName = new Map(US_STATES.map(([name, code]) => [name, code]));
const stateNamesByLength = [...stateByName.keys()].toSorted((a, b) => b.length - a.length);

/**
 * Small lexical world bridges retrieval cannot infer from embeddings: ordinal suffixes and US
 * state names/abbreviations/demonyms. They are additions to the query, never replacements.
 */
export function expandQueryLexicon(query: string): string {
  const additions: string[] = [];
  for (const match of query.matchAll(/\b(\d{1,3})(?:st|nd|rd|th)\b/gi)) additions.push(match[1]!);
  const lower = query.toLowerCase();
  const tokens = new Set(lower.match(/[\p{L}]+/gu) ?? []);
  for (const name of stateNamesByLength) {
    if (!new RegExp(`\\b${name}\\b`, "i").test(query)) continue;
    const code = stateByName.get(name)!;
    if (!AMBIGUOUS_STATE_ABBREVIATIONS.has(code)) additions.push(code);
    const demonym = STATE_DEMONYMS[name];
    if (demonym) additions.push(demonym);
  }
  for (const match of query.matchAll(/\b[A-Z]{2}\b/g)) {
    const token = match[0]!.toLowerCase();
    const entry = US_STATES.find(([, code]) => code === token);
    if (!entry) continue;
    const name = entry[0];
    const before = query.slice(0, match.index).trimEnd().toLowerCase();
    const geographic =
      before.endsWith(",") ||
      /(?:^|\s)(?:in|from|to|near|visit|visited|visiting|live|lives|lived|state|city)$/.test(
        before,
      );
    if (!geographic || AMBIGUOUS_STATE_ABBREVIATIONS.has(token)) continue;
    additions.push(name);
    const demonym = STATE_DEMONYMS[name];
    if (demonym) additions.push(demonym);
  }
  for (const [name, code] of US_STATES) {
    const demonym = STATE_DEMONYMS[name];
    if (!demonym || !tokens.has(demonym)) continue;
    additions.push(name);
    if (!AMBIGUOUS_STATE_ABBREVIATIONS.has(code)) additions.push(code);
  }
  return [...new Set(additions)].join(" ");
}

/**
 * Resolves what a short or referential turn is about before retrieval runs: a pronoun takes its
 * content words from the last few turns, and a named entity pulls in the entities the knowledge
 * graph links it to, so a question about one thing finds memories that name the other.
 */
export function resolveQuery(input: {
  readonly query: string;
  readonly recentTurns?: readonly string[];
  readonly graph?: KnowledgeGraph;
  readonly subject?: MemorySubject;
  readonly now: number;
  readonly settings: SelectionSettings;
}): ResolvedQuery {
  const query = input.query.trim();
  const settings = input.settings;
  const window = queryTimeWindow(query, input.now);
  if (!settings.queryExpansion) return { text: query, borrowed: "", entities: [], window };

  const own = contentWords(query);
  const recent = (input.recentTurns ?? []).slice(-settings.expandTurns);
  const needsReference = own.size < 6 || REFERENCE.test(query);
  const borrowed: string[] = [];
  if (needsReference)
    for (const turn of recent.toReversed()) {
      if (turn === query) continue;
      for (const word of contentWords(turn))
        if (!own.has(word) && !borrowed.includes(word)) borrowed.push(word);
      if (borrowed.length >= 24) break;
    }
  const borrowedText = borrowed.slice(0, 24).join(" ");

  const entities: string[] = [];
  if (input.graph && input.subject) {
    const seed = [query, borrowedText].filter(Boolean).join(" ");
    for (const entity of input.graph.mentionedIn(seed, input.subject, 4)) {
      entities.push(entity.name);
      // One hop out: a question about a project should also reach memories naming its tools.
      for (const fact of input.graph.factsAbout(entity.id).slice(0, 3))
        for (const id of [fact.src, fact.dst])
          if (id !== entity.id) {
            const other = input.graph.entity(id);
            if (other && other.subject === input.subject && other.name.length >= 3)
              entities.push(other.name);
          }
    }
  }
  const uniqueEntities = [...new Set(entities)].slice(0, 8);
  const lexical = expandQueryLexicon(query);
  return {
    text: [query, lexical, borrowedText, uniqueEntities.join(" ")].filter(Boolean).join(" "),
    borrowed: borrowedText,
    entities: uniqueEntities,
    window,
  };
}

export interface SelectionCandidate {
  readonly id: string;
  readonly text: string;
  readonly relevance: number;
  /** Fused rank score; only ordering within one query. */
  readonly score?: number;
  /** Cross-encoder score forced into 0..1, when a reranker ran on this turn. */
  readonly rerank?: number | null;
  readonly pinned?: boolean;
  readonly created?: number;
  readonly eventAt?: number | null;
}

export type DropReason =
  | "below_floor"
  | "duplicate"
  | "marginal_stop"
  | "over_ceiling"
  | "over_budget";

export interface SelectedMemory {
  readonly id: string;
  readonly text: string;
  readonly value: number;
  readonly marginal: number;
  readonly relevance: number;
  readonly created: number;
  readonly eventAt: number | null;
}

export interface SelectionResult {
  readonly selected: readonly SelectedMemory[];
  readonly dropped: Readonly<Record<DropReason, number>>;
  /** Candidates that entered ranking, before the floor and the ceiling. */
  readonly considered: number;
}

const noDrops = (): Record<DropReason, number> => ({
  below_floor: 0,
  duplicate: 0,
  marginal_stop: 0,
  over_ceiling: 0,
  over_budget: 0,
});

/**
 * Keeps items by calibrated relevance and marginal value instead of a count: rank the wide pool,
 * then take the best item each round while it clears the floor, is not the same memory twice, and
 * adds more than `marginalCutoff` over what is already selected. The byte budget is a cap, not a
 * target, so a turn where nothing earns its bytes injects nothing.
 */
export function selectMemories(input: {
  readonly candidates: readonly SelectionCandidate[];
  readonly query: string;
  readonly settings: SelectionSettings;
  /** Learned from feedback: 0..1, 0.5 when nothing is known about this memory yet. */
  readonly usefulness?: (id: string) => number;
  /** Bytes an item would take, with the slot's snippet trimming applied. */
  readonly bytesOf?: (candidate: SelectionCandidate) => number;
  readonly budgetBytes?: number;
}): SelectionResult {
  const settings = input.settings;
  const queryWords = contentWords(input.query);
  const dropped = noDrops();
  const pool = input.candidates.slice(0, Math.max(0, settings.poolSize));
  const considered = pool.length;
  const scored = pool.flatMap((c) => {
    if (!c.pinned && c.relevance < settings.relevanceFloor) {
      dropped.below_floor++;
      return [];
    }
    const textWords = contentWords(c.text);
    const covered = queryWords.size
      ? [...queryWords].filter((w) => textWords.has(w)).length / queryWords.size
      : 0;
    // Weights are renormalised over the terms this turn actually has.
    let value = settings.relevanceWeight * c.relevance + settings.lexicalWeight * covered;
    let mass = settings.relevanceWeight + settings.lexicalWeight;
    if (c.rerank !== null && c.rerank !== undefined) {
      value += settings.rerankWeight * clamp(c.rerank, 0, 1);
      mass += settings.rerankWeight;
    }
    value = mass > 0 ? value / mass : c.relevance;
    const prior = input.usefulness?.(c.id);
    if (prior !== undefined) value += settings.usefulnessWeight * (clamp(prior, 0, 1) - 0.5) * 2;
    return [{ c, value: clamp(value, 0, 1.5) }];
  });

  const selected: SelectedMemory[] = [];
  const selectedGrams: Set<string>[] = [];
  let usedBytes = 0;
  let hardStops = 0;
  while (scored.length > 0) {
    if (selected.length >= settings.ceiling) {
      dropped.over_ceiling += scored.length;
      break;
    }
    let bestIndex = -1;
    let bestMarginal = -Infinity;
    for (let i = 0; i < scored.length; i++) {
      const item = scored[i]!;
      // Novelty: how much of this item is not already in what we selected.
      let overlap = 0;
      for (const prior of selectedGrams)
        overlap = Math.max(overlap, containment(item.c.text, prior));
      const marginal = item.value * (1 - overlap);
      if (marginal > bestMarginal) {
        bestMarginal = marginal;
        bestIndex = i;
      }
    }
    const item = scored[bestIndex]!;
    const reason = dropReasonOf(item.value, bestMarginal, settings);
    if (reason !== null) {
      dropped[reason] += scored.length;
      break;
    }
    const bytes = input.bytesOf?.(item.c) ?? 0;
    if (input.budgetBytes !== undefined && usedBytes + bytes > input.budgetBytes) {
      // A long item does not end the turn's recall; a run of them does.
      dropped.over_budget++;
      scored.splice(bestIndex, 1);
      if (++hardStops >= 3) break;
      continue;
    }
    hardStops = 0;
    usedBytes += bytes;
    selected.push({
      id: item.c.id,
      text: item.c.text,
      value: item.value,
      marginal: bestMarginal,
      relevance: item.c.relevance,
      created: item.c.created ?? 0,
      eventAt: item.c.eventAt ?? null,
    });
    selectedGrams.push(trigrams(item.c.text));
    scored.splice(bestIndex, 1);
  }
  return { selected, dropped, considered };
}

function dropReasonOf(
  value: number,
  marginal: number,
  settings: SelectionSettings,
): DropReason | null {
  if (marginal >= settings.marginalCutoff) return null;
  // A near-duplicate is dropped as a duplicate; a weak item as a marginal stop.
  return marginal < value * 0.5 ? "duplicate" : "marginal_stop";
}

/** Ids only: which injected memories a reply used, and the feedback that says the injection missed. */
export type InjectionSignal = "used" | "unused" | "missed" | "corrected";

export interface InjectionFeedback {
  readonly memoryId: string;
  readonly signal: InjectionSignal;
  readonly at: number;
}

/**
 * The mind's record of how its own injections went, kept as ids and signals only so nothing here
 * can hold message text. Tuning reads it as a per-memory usefulness prior.
 */
export class InjectionJournal {
  readonly #db: TessDatabase;
  readonly #cache = new Map<string, { used: number; other: number }>();
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  record(input: {
    readonly subject: MemorySubject;
    readonly memoryIds: readonly string[];
    readonly signal: InjectionSignal;
    readonly at?: number;
  }) {
    if (input.memoryIds.length === 0) return 0;
    const at = input.at ?? this.#db.now();
    let n = 0;
    this.#db.transaction(() => {
      for (const memoryId of [...new Set(input.memoryIds)].slice(0, 200)) {
        this.#db.sql
          .prepare("INSERT INTO mind_injection(id,at,subject,memory_id,signal) VALUES(?,?,?,?,?)")
          .run(NodeCrypto.randomUUID(), at, input.subject, memoryId, input.signal);
        this.#cache.delete(memoryId);
        n++;
      }
    });
    return n;
  }

  /** Laplace-smoothed 0..1, 0.5 when nothing is known; used as a gentle prior, never a gate. */
  usefulness(memoryId: string): number {
    const cached = this.#cache.get(memoryId);
    if (cached) return (cached.used + 1) / (cached.used + cached.other + 2);
    const row = this.#db.sql
      .prepare(
        "SELECT SUM(CASE WHEN signal='used' THEN 1 ELSE 0 END) AS used, SUM(CASE WHEN signal='used' THEN 0 ELSE 1 END) AS other FROM mind_injection WHERE memory_id=?",
      )
      .get(memoryId);
    const used = Number(row?.used ?? 0);
    const other = Number(row?.other ?? 0);
    this.#cache.set(memoryId, { used, other });
    return (used + 1) / (used + other + 2);
  }

  /** A prior bound to one database read, cheap enough to call for every candidate. */
  usefulnessOf(ids: readonly string[]): ReadonlyMap<string, number> {
    const out = new Map<string, number>();
    if (ids.length === 0) return out;
    const rows = this.#db.sql
      .prepare(
        `SELECT memory_id AS id,
           SUM(CASE WHEN signal='used' THEN 1 ELSE 0 END) AS used,
           SUM(CASE WHEN signal='used' THEN 0 ELSE 1 END) AS other
         FROM mind_injection WHERE memory_id IN (SELECT value FROM json_each(?)) GROUP BY memory_id`,
      )
      .all(JSON.stringify([...new Set(ids)].slice(0, 200)));
    for (const r of rows)
      out.set(String(r.id), (Number(r.used) + 1) / (Number(r.used) + Number(r.other) + 2));
    return out;
  }

  /** Totals for the weekly page and for the tuner's own reporting. */
  totals(since: number): Readonly<Record<InjectionSignal, number>> {
    const out: Record<InjectionSignal, number> = { used: 0, unused: 0, missed: 0, corrected: 0 };
    for (const r of this.#db.sql
      .prepare("SELECT signal, COUNT(*) AS n FROM mind_injection WHERE at >= ? GROUP BY signal")
      .all(since))
      out[String(r.signal) as InjectionSignal] = Number(r.n);
    return out;
  }

  prune(before: number): number {
    return Number(
      this.#db.sql.prepare("DELETE FROM mind_injection WHERE at < ?").run(before).changes,
    );
  }
}

/**
 * Results computed from a partial transcript, kept until the final text arrives. A turn that
 * starts retrieval while Krish is still speaking begins with a warm result instead of a cold scan,
 * which is what keeps this off the critical path.
 */
export interface SpeculativeMatch<T> {
  readonly value: T;
  readonly draft: string;
  /** False when the final text only extends the draft and should be re-ranked against it. */
  readonly exact: boolean;
  readonly shared: number;
}

export class SpeculativeRetrieval<T> {
  readonly #entries = new Map<
    string,
    { draft: string; value: T; at: number; ttlMs: number | null }
  >();
  readonly #max: number;
  readonly #ttlMs: number;
  readonly #minChars: number;
  #hits = 0;
  #misses = 0;
  constructor(
    input: {
      readonly maxEntries?: number;
      readonly ttlMs?: number;
      readonly minChars?: number;
    } = {},
  ) {
    this.#max = Math.max(1, input.maxEntries ?? 8);
    this.#ttlMs = Math.max(0, input.ttlMs ?? 120_000);
    this.#minChars = Math.max(1, input.minChars ?? 8);
  }

  /**
   * Holds one warm result. A draft that only ever had a few seconds of relevance — speech that is
   * still arriving, say — passes its own `ttlMs`, and it dies at that point even while the cache
   * itself lives longer. Replacing a key supersedes the draft it held.
   */
  put(key: string, draft: string, value: T, at: number, ttlMs?: number) {
    this.#entries.delete(key);
    this.#entries.set(key, {
      draft: normalize(draft),
      value,
      at,
      ttlMs: ttlMs === undefined ? null : Math.max(0, ttlMs),
    });
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /**
   * The warm result for this text, if a draft shares enough of its opening. Speech recognition
   * revises words it already emitted, so this compares a prefix rather than requiring containment.
   */
  get(key: string, text: string, now: number): SpeculativeMatch<T> | null {
    const entry = this.#entries.get(key);
    const wanted = normalize(text);
    const ttl = entry?.ttlMs ?? this.#ttlMs;
    if (!entry || now - entry.at > ttl || wanted.length < this.#minChars) {
      this.#misses++;
      return null;
    }
    const shared = commonPrefix(entry.draft, wanted);
    const shorter = Math.min(entry.draft.length, wanted.length);
    const prefixHit = shorter >= this.#minChars && shared >= shorter * 0.75;
    if (!prefixHit && !sameUtteranceAfterRepair(entry.draft, wanted)) {
      this.#misses++;
      return null;
    }
    this.#hits++;
    return {
      value: entry.value,
      draft: entry.draft,
      exact: shared === wanted.length && shared === entry.draft.length,
      shared,
    };
  }

  get stats() {
    return { hits: this.#hits, misses: this.#misses, entries: this.#entries.size };
  }

  clear() {
    this.#entries.clear();
  }
}

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * A repaired draft: the words it was about to say are still in the final text, even if a name in
 * the middle changed. Deliberately narrow, so two different turns never match just because they
 * open with the same words.
 */
function sameUtteranceAfterRepair(draft: string, wanted: string) {
  const wasAbout = contentWords(draft);
  const nowAbout = contentWords(wanted);
  if (wasAbout.size < 2 || nowAbout.size < 2) return false;
  const tokens = normalize(draft)
    .split(" ")
    .filter((token) => token.length > 2);
  if (tokens.length < 2) return false;
  // Both trailing words still adjacent in the final text, and half the draft surviving with them.
  if (!normalize(wanted).includes(tokens.slice(-2).join(" "))) return false;
  const words = [...wasAbout];
  return words.filter((w) => nowAbout.has(w)).length / words.length >= 0.5;
}

function commonPrefix(a: string, b: string) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  // Back up to a word boundary so a half-typed word does not count as shared.
  if (i < a.length && i < b.length && a[i] !== " " && b[i] !== " ") {
    const space = a.lastIndexOf(" ", i);
    if (space > 0) i = space;
  }
  return i;
}

/** A wall-clock budget for work that must not delay a turn. Deadlines never throw; callers check. */
export interface RetrievalDeadline {
  readonly ms: number;
  /** True once the budget is gone; the caller injects whatever is ready and never waits. */
  expired(): boolean;
  elapsed(): number;
}

export const startDeadline = (
  ms: number,
  now: () => number = () => performance.now(),
): RetrievalDeadline => {
  const started = now();
  return {
    ms,
    expired: () => now() - started >= ms,
    elapsed: () => now() - started,
  };
};

/** What retrieval may spend before the turn waits on it: voice is tighter than text. */
export const deadlineFor = (mode: ContextMode) => (mode === "voice" ? 30 : 150);
