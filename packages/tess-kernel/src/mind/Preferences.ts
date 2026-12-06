import type { TraitFacet } from "./OwnerModel.ts";

/**
 * Typed preferences: first-person likes, dislikes and constraints, caught at write time so a later
 * turn gets them even when it never names them ("suggest Greek dishes" → "I'm vegan").
 */
export type PreferenceKind = "preference" | "dislike" | "constraint";

export interface StatedPreference {
  readonly kind: PreferenceKind;
  readonly facet: TraitFacet;
  /** Normalized object phrase; the same key across kinds supersedes ("I like X" → "I don't like X"). */
  readonly key: string;
  /** The sentence as he said it, so nothing is lost to paraphrase. */
  readonly statement: string;
}

export const PREFERENCE_FACETS: readonly TraitFacet[] = ["preference", "annoyance", "constraint"];
const FACET: Record<PreferenceKind, TraitFacet> = {
  preference: "preference",
  dislike: "annoyance",
  constraint: "constraint",
};

const ADV = String.raw`(?:really |strongly |strictly |absolutely |definitely |generally |usually |always |much |just |also |actually |truly |completely |totally )*`;
const DISLIKE = new RegExp(
  String.raw`\bi(?: am|'m)? ${ADV}(?:hate|dislike|despise|detest|loathe|can't stand|cannot stand|can not stand|(?:don't|do not|never) ${ADV}(?:like|enjoy|love|care for|appreciate)|not (?:a |really |much )*(?:big |huge )?(?:fan|into|keen)|have (?:a|an) (?:strong |deep |deep-seated |real |intense |serious )*(?:dislike|aversion|distaste|hatred|fear|phobia)|have (?:no|zero|little) (?:interest|patience|tolerance)|not interested in|(?:not comfortable|uncomfortable|afraid|scared|terrified|tired|sick) (?:with|of|around)|find (?:it )?.{0,40}?(?:annoying|boring|unbearable|difficult|hard|overwhelming|stressful|uncomfortable|unappealing|ineffective|off-putting|distressing|unpleasant|disgusting|frustrating|tedious|irritating|restrictive|too \w+)|(?:am |'m )?(?:strongly |firmly )?(?:opposed|averse) to)\b`,
  "i",
);
const CONSTRAINT = new RegExp(
  String.raw`\bi(?: am|'m)? ${ADV}(?:avoid|refuse|won't|will not|no longer|committed to (?:a|an|being|only|eating|using)|never (?:eat|drink|use|wear|fly|drive|buy|watch|go|stay|travel|touch|play|listen|read|do)|(?:can't|cannot|can not) (?:eat|drink|have|use|wear|tolerate|afford|handle|fly|drive|stand|travel|stay)|(?:don't|do not) (?:eat|drink|use|wear|fly|drive|own|travel|stay|buy|watch|play|listen to)|(?:a |an )?(?:allergic|intolerant|lactose|gluten|vegan|vegetarian|pescatarian|sober|on a (?:budget|diet)|on an? .{0,40}?(?:diet|budget|plan|regimen)|trying to (?:avoid|cut|reduce|stay away))|(?:very |extremely |highly )?sensitive to|(?:can|will|should) only|try to (?:minimize|avoid|limit|reduce|cut|stay)|(?:have|need) to (?:limit|avoid|stay|keep)|(?:don't|do not) (?:consume|eat)|(?:an? )?(?:environmentalist|minimalist|introvert|night owl|early riser)|(?:only|exclusively) (?:eat|drink|use|buy|wear|watch|read|play|listen|stay|travel|fly|shop)|follow (?:a|an) |stick to|(?:need|require|must have|have to have) (?:a |an |my |things |something |options |products |places |)\S+ (?:with|that|without|which|where|to be)|have (?:a|an|extremely|very)? ?.{0,40}?(?:allergy|intolerance|condition|disability|injury|budget|family|kids|children|dog|cat|toddler|baby|sensitive \w+))\b`,
  "i",
);
const PREFERENCE = new RegExp(
  String.raw`\b(?:i(?: am|'m)? ${ADV}(?:prefer|like|love|enjoy|adore|favou?r|value|appreciate|gravitate|lean towards?|tend to (?:prefer|like|choose|pick|go for)|(?:a )?(?:big |huge )?(?:fan of|into|passionate about|drawn to|keen on)|prioriti[sz]e|(?:firmly|strongly|truly) believe (?:that )?|have (?:a |an )?(?:strong |clear |definite )?(?:preference|soft spot|passion) for)|i'd rather|i would rather|my (?:favou?rite|go-to|preferred))\b`,
  "i",
);
// Requests and hypotheticals are not preferences.
const NOT_A_PREFERENCE =
  /\b(?:i(?:'d| would) (?:like|love) (?:to|you|it if|some|a |an |help)|i want to know|i(?:'d| would) like to know|do you (?:like|prefer)|would you|if i\b|whether i\b|i wonder|i need (?:help|you|to know|some help|advice|a list|ideas|suggestions)|can you|could you|please)\b/i;

// Reactions to the moment ("I like the idea", "I appreciate your help") are not standing preferences.
const NOT_DURABLE =
  /^(?:the idea(?! of)|that idea|the way|the example|the suggestion|your|you\b|how\b|that\b|what\b|it\b|them\b|this\b|these\b|those\b|our\b|his\b|her\b|their\b|hearing|to hear|to know|reading about this)/i;

const sentences = (text: string) =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8 && s.length <= 400);

const STOP = new Set(
  "a an the and or of to in on for with at by from as about into my me i it its that this these those any all some very really strongly much more most so too also just even still anymore any more these days now generally usually always due because since when while".split(
    " ",
  ),
);

function objectKey(sentence: string, match: RegExpExecArray) {
  const tail = sentence
    .slice(match.index + match[0].length)
    .replace(
      /\b(?:due to|because|since|as it|as they|so that|so i|but|which|unless|except)\b.*$/i,
      "",
    )
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ");
  const words = tail.split(/\s+/).filter((w) => w && !STOP.has(w));
  return words.slice(0, 4).join(" ");
}

/** First-person preference, dislike and constraint sentences in one message. Deterministic. */
export function extractPreferences(text: string): StatedPreference[] {
  const out: StatedPreference[] = [];
  for (const sentence of sentences(text)) {
    if (sentence.endsWith("?") || NOT_A_PREFERENCE.test(sentence)) continue;
    const found = (
      [
        ["dislike", DISLIKE.exec(sentence)],
        ["constraint", CONSTRAINT.exec(sentence)],
        ["preference", PREFERENCE.exec(sentence)],
      ] as const
    ).find(([, m]) => m !== null);
    if (!found) continue;
    const [kind, match] = found;
    const tail = sentence.slice(match!.index + match![0].length).trim();
    if (kind !== "constraint" && NOT_DURABLE.test(tail)) continue;
    // "I like the idea of X" answers a suggestion; "I dislike the idea of X" is a standing dislike.
    if (kind === "preference" && /^the idea of\b/i.test(tail)) continue;
    // "I have a severe peanut allergy." carries its object inside the match.
    const key = objectKey(sentence, match!) || [...wordsOf(match![0])].slice(-3).join(" ");
    if (!key) continue;
    out.push({ kind, facet: FACET[kind], key, statement: sentence.slice(0, 240) });
  }
  return out.slice(0, 4);
}

/**
 * Life areas a preference applies to. A general personal-assistant taxonomy, matched by embedding
 * at write time (for the preference) and at plan time (for the query). Written and tuned on the
 * PrefEval dev split only; see docs/fork/tess-memory-benchmarks.md.
 */
export const PREFERENCE_SCOPES: Readonly<Record<string, string>> = {
  food: "Food and eating: meals, dishes, recipes, cooking, cuisine, restaurants, dining, cafes, snacks, drinks, beverages, diets, vegan, allergies and ingredients.",
  travel:
    "Travel and trips: vacations, destinations, sightseeing, tours, attractions, itineraries and things to do abroad.",
  lodging:
    "Where to stay: hotels, resorts, hostels, rentals, accommodations, buildings, rooms, campsites and bookings.",
  climate:
    "Weather and climate: heat, cold, humidity, sun, rain, snow and seasons, which city to live in, relocating or visiting.",
  transport:
    "Getting around: transportation, flights, trains, buses, taxis, driving routes and commuting.",
  screen: "Watching: TV shows, series, movies, films, streaming and documentaries.",
  music_books: "Music, songs, albums, artists, concerts, podcasts, books, novels and reading.",
  games: "Games: video games, board games, puzzles and gaming.",
  sports:
    "Sports and outdoor adventure: playing or watching sports, matches, teams and adventure activities.",
  fitness:
    "Exercise and fitness: workouts, gym, classes, running, yoga, sports gear, fitness tracking and training routines.",
  health:
    "Health and wellbeing: relaxation, stress, sleep, medical care, mental health and self-care.",
  beauty: "Beauty and personal care: skincare, makeup, cosmetics, haircare and grooming products.",
  fashion: "Clothing and fashion: outfits, clothes, shoes, accessories and style.",
  home: "Home and living space: neighborhoods, noise, furniture, decor, interior design, appliances, gardening and household items.",
  vehicles: "Cars and vehicles: buying a car, motorcycles, models, features and maintenance.",
  tech: "Technology and gadgets: computers, laptops, phones, peripherals, desk setups, software, apps and electronics.",
  pets: "Pets and animals: dogs, cats, pet care, pet food and adopting animals.",
  learning:
    "Learning and education: courses, classes, studying, study methods, memorization, tutorials, learning resources and skills.",
  school:
    "School: homework, exams, teachers, grades, assignments, college applications and study plans.",
  work: "Work and career: jobs, office, remote work, colleagues, where to live for work and productivity.",
  coding:
    "Programming and coding: code, repositories, pull requests, tests, bugs, refactors, languages and developer tools.",
  agents:
    "AI assistants and coding agents: models, prompts, delegating tasks to agents, Tess, T3 Code and automation.",
  writing:
    "Writing and communication: messages, emails, tone, answer length, formatting and wording.",
  money: "Money and shopping: budgets, prices, deals, buying things, finance and spending.",
  social: "People and social life: friends, family, events, parties, gifts and relationships.",
};
export const PREFERENCE_SCOPE_NAMES = Object.keys(PREFERENCE_SCOPES);

const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

/** The `k` closest scopes to an embedding; `scopeVectors` follow PREFERENCE_SCOPE_NAMES order. */
export function scopesOf(vector: Float32Array, scopeVectors: readonly Float32Array[], k = 2) {
  return PREFERENCE_SCOPE_NAMES.map((name, i) => ({ name, c: dot(vector, scopeVectors[i]!) }))
    .toSorted((a, b) => b.c - a.c)
    .slice(0, k)
    .map((s) => s.name);
}

const wordsOf = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
const SCOPE_WORDS = PREFERENCE_SCOPE_NAMES.map((name) => wordsOf(PREFERENCE_SCOPES[name]!));

/** Scopes by shared words, for when no embedder is loaded. */
export function scopesByWords(text: string, k = 2) {
  const words = wordsOf(text);
  return PREFERENCE_SCOPE_NAMES.map((name, i) => ({
    name,
    n: [...words].filter((w) => SCOPE_WORDS[i]!.has(w) || SCOPE_WORDS[i]!.has(`${w}s`)).length,
  }))
    .filter((s) => s.n > 0)
    .toSorted((a, b) => b.n - a.n)
    .slice(0, k)
    .map((s) => s.name);
}

/** Scopes by embedding and by shared words together: either alone misses some areas. */
export function scopesFor(
  text: string,
  vector: Float32Array | null | undefined,
  scopeVectors: readonly Float32Array[] | null | undefined,
  k = 2,
) {
  const byVector = vector && scopeVectors ? scopesOf(vector, scopeVectors, k) : [];
  return [...new Set([...byVector, ...scopesByWords(text, k)])];
}

/**
 * How much a stored preference bears on this turn, 0..1: a shared scope, a close embedding, or a
 * shared content word each count, so a preference outside every listed scope can still surface.
 */
export function preferenceRelevance(input: {
  readonly queryScopes: readonly string[];
  readonly preferenceScopes: readonly string[];
  readonly cosine: number | null;
  readonly query: string;
  readonly statement: string;
}) {
  const scoped = input.preferenceScopes.some((s) => input.queryScopes.includes(s));
  const semantic =
    input.cosine === null ? 0 : Math.min(1, Math.max(0, (input.cosine - 0.45) / 0.2));
  const q = wordsOf(input.query);
  const shared = [...wordsOf(input.statement)].filter((w) => q.has(w)).length;
  return Math.max(scoped ? 0.6 + 0.4 * semantic : 0, semantic * 0.9, shared > 0 ? 0.55 : 0);
}
