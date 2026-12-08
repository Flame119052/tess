import { containsSecretLike } from "../memory/redact.ts";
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
  /\b(?:i(?:'d| would) (?:like|love) (?:to|you|it if|some|a |an |help)|i want to know|i want you to (?!know\b)|i(?:'d| would) like to know|do you (?:like|prefer)|would you|if i\b|whether i\b|i wonder|i need (?:help|you|to know|some help|advice|a list|ideas|suggestions)|can you|could you|please)\b/i;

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
  "a an the and or of to in on for with at by from as about into my me i it its that this these those any all some very really strongly much more most so too also just even still anymore any more these days now generally usually always due because since when while is".split(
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
    if (sentence.endsWith("?") || NOT_A_PREFERENCE.test(sentence) || containsSecretLike(sentence))
      continue;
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
    const fallback = match![0]
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w && !STOP.has(w));
    const key = objectKey(sentence, match!) || fallback.slice(-3).join(" ");
    if (!key || containsSecretLike(key)) continue;
    out.push({ kind, facet: FACET[kind], key, statement: sentence.slice(0, 240) });
  }
  return out.slice(0, 4);
}

export interface SemanticPreferencePrototypes {
  readonly preference: readonly Float32Array[];
  readonly dislike: readonly Float32Array[];
  readonly constraint: readonly Float32Array[];
  readonly negative: readonly Float32Array[];
  readonly preferenceCenter?: Float32Array;
  readonly dislikeCenter?: Float32Array;
  readonly constraintCenter?: Float32Array;
  readonly positiveCenter?: Float32Array;
  readonly negativeCenter?: Float32Array;
}

/**
 * Broad first-person stance examples, not benchmark cases. Their embeddings make a tiny local
 * few-shot classifier; matching stays on-device and reuses the retrieval embedder.
 */
export const SEMANTIC_PREFERENCE_PROTOTYPES = {
  preference: [
    "I prefer quiet places when I work.",
    "I love trying new restaurants.",
    "I enjoy handmade products.",
    "I like minimalist design.",
    "I am a big fan of independent films.",
    "I value practical recommendations.",
    "I tend to choose comfortable clothing.",
    "My favorite way to exercise is swimming.",
    "I appreciate detailed step-by-step explanations.",
    "I gravitate toward small local businesses.",
    "I usually pick window seats.",
    "I learn best through hands-on practice.",
    "I am happiest when plans are organized in advance.",
    "I feel best when meals are simple and healthy.",
  ],
  dislike: [
    "I hate noisy environments.",
    "I dislike crowded places.",
    "I can not stand strong perfume.",
    "I do not like unpredictable schedules.",
    "I am not a fan of horror movies.",
    "I find repetitive tasks exhausting.",
    "Loud music gives me a headache.",
    "I feel uncomfortable in large crowds.",
    "I prefer not to use complicated gadgets.",
    "I am afraid of flying.",
    "I get anxious in unfamiliar places.",
    "I strongly dislike waiting in long lines.",
    "I really hate overly sweet desserts.",
    "I find bright fluorescent lighting unpleasant.",
  ],
  constraint: [
    "I avoid shellfish because of an allergy.",
    "I never drink coffee after noon.",
    "I only buy cruelty-free products.",
    "I can not eat gluten.",
    "I need wheelchair accessible places.",
    "I have to stay within a strict budget.",
    "I always choose nonstop flights.",
    "I exclusively use fragrance-free products.",
    "I am allergic to peanuts.",
    "I follow a vegan diet.",
    "I stick to hotels with a gym.",
    "I only work with open-source software.",
    "I require step-by-step instructions.",
    "I must avoid noisy environments because of migraines.",
  ],
  negative: [
    "Can you recommend a hotel in Paris?",
    "I want to know what you think about jazz.",
    "Please tell me about virtual reality.",
    "I need help planning a trip.",
    "I liked that suggestion.",
    "I enjoyed the movie you recommended.",
    "I appreciate your help.",
    "I would like you to make it shorter.",
    "I am going to Paris next week.",
    "I have a meeting tomorrow.",
    "My brother likes jazz.",
    "Do you prefer coffee or tea?",
    "I wonder whether I should buy a car.",
    "What are the best restaurants nearby?",
    "I am looking for a birthday gift.",
    "I will visit my family next month.",
    "I just bought a new phone.",
    "I think that sounds good.",
    "I want to plan a party next weekend.",
    "I am trying to decide which laptop to buy.",
    "I ran the tests and two of them failed.",
    "I fixed that bug yesterday.",
    "I am working on this pull request right now.",
    "The build is broken on this branch.",
    "I am stuck on this error message.",
    "I need you to review this diff.",
    "I just deployed the service.",
  ],
} as const;

const unitCosine = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length && i < b.length; i++) {
    s += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? s / Math.sqrt(aa * bb) : 0;
};
const centroidOf = (vectors: readonly Float32Array[]) => {
  const out = new Float32Array(vectors[0]?.length ?? 0);
  for (const vector of vectors)
    for (let i = 0; i < out.length; i++) out[i]! += vector[i]! / vectors.length;
  return out;
};

const FIRST_PERSON =
  /\b(?:i|i'm|i am|me|myself)\b|\bmy\s+(?:favorite|favourite|preferred|preference|go-to|diet|allergy)\b/i;
const FIRST_PERSON_STANCE =
  /^\s*\bi(?:\s+am|'m)?\s+(?:really\s+|strongly\s+|actually\s+)*(?:(?:do\s+not|don't|did\s+not|didn't)\s+(?:really\s+|strongly\s+|actually\s+)*)?(?:like|liked|love|loved|enjoy|enjoyed|hate|hated|dislike|disliked|prefer|preferred|appreciate|appreciated)\s+/i;
const ONE_OFF_OR_SENSITIVE =
  /\b(?:today|tonight|right\s+now|this\s+morning|yesterday|last\s+(?:night|week|month|year)|\d+\s+(?:days?|weeks?|months?|years?)\s+ago|this\s+(?:pr|pull\s+request|branch|bug|error|test|file|function|check|build|version|diff|implementation)|that\s+(?:function|error|bug|test|suggestion|movie|implementation)|my\s+(?:husband|wife|partner|boyfriend|girlfriend|mom|dad|mother|father|sister|brother|friend|boss)|relationship|politics?|republican|democrat|religion|religious|church|mosque|temple|diagnosed|diagnosis|depression|cancer|therapy|therapist)\b/i;
const OBJECT_PATTERNS = [
  /\b(?:hate|dislike|despise|detest|loathe|love|like|enjoy|adore|prefer)\s+(.+?)(?:\s+(?:and|but|because|since|when|if)\b|[.;]|$)/i,
  /\b(?:find|think)\s+(.+?)\s+(?:disorienting|annoying|boring|unpleasant|stressful|overwhelming|difficult|hard|uncomfortable|off-putting|unappealing|frustrating)\b/i,
  /\b(?:learn|work|perform|focus)\s+best\s+(?:in|with|through|by)\s+(.+?)(?:\s+(?:rather than|instead of|because|when)\b|[.;]|$)/i,
  /\bonly\s+(?:book|choose|buy|use|stay at|stay in|travel with|fly|eat at|shop at)\s+(.+?)(?:\s+(?:because|since|when)\b|[.;]|$)/i,
  /\b(?:get|feel|become|am)\s+(?:extremely|very|really)?\s*(?:anxious|uncomfortable|overwhelmed|stressed)\s+(?:in|around|with)\s+(.+?)(?:\s+(?:and|because|when)\b|[.;]|$)/i,
  /\bprefer\s+not\s+to\s+(?:use|dine|eat|stay|go|visit|watch|listen)(?:\s+(?:at|to|in))?\s+(.+?)(?:\s+(?:and|because|when)\b|[.;]|$)/i,
] as const;
const KEY_STOP = new Set(
  `${[...STOP].join(" ")} prefer prefers preferred like love enjoy hate dislike find feel get gets extremely really very much greatly strongly only exclusively always usually often best rather than instead use using listen listens book books dine dining eat eating stay staying them it they these those do does did not never can could would should will i me my myself am im`.split(
    " ",
  ),
);
const keyWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !KEY_STOP.has(w));
const semanticObjectKey = (sentence: string) => {
  for (const pattern of OBJECT_PATTERNS) {
    const match = pattern.exec(sentence);
    const words = match?.[1] ? keyWords(match[1]) : [];
    if (words.length > 0) return words.slice(0, 4).join(" ");
  }
  return keyWords(sentence).slice(0, 4).join(" ");
};

/** Cheap lexical candidates for the embedding fallback, capped before any ONNX work runs. */
export function semanticPreferenceCandidates(
  text: string,
  excludedStatements: ReadonlySet<string> = new Set(),
  cap = 8,
): string[] {
  return sentences(text)
    .filter(
      (sentence) =>
        !sentence.endsWith("?") &&
        !NOT_A_PREFERENCE.test(sentence) &&
        FIRST_PERSON.test(sentence) &&
        !ONE_OFF_OR_SENSITIVE.test(sentence) &&
        !NOT_DURABLE.test(sentence.replace(FIRST_PERSON_STANCE, "")) &&
        !containsSecretLike(sentence) &&
        !excludedStatements.has(sentence.slice(0, 240)),
    )
    .slice(0, cap);
}

export interface SemanticPreferenceMatch {
  readonly preference: StatedPreference;
  readonly confidence: number;
  readonly positive: number;
  readonly negative: number;
}

/**
 * Few-shot embedding extraction for first-person durable stances the deterministic patterns do
 * not know. The lexical gate is deliberate: semantic similarity alone treats direct questions as
 * nearby preference statements.
 */
export function extractSemanticPreferences(
  text: string,
  embeddings: readonly (Float32Array | null | undefined)[],
  prototypes: SemanticPreferencePrototypes,
  excludedStatements: ReadonlySet<string> = new Set(),
): SemanticPreferenceMatch[] {
  const out: SemanticPreferenceMatch[] = [];
  const preferenceCenter = prototypes.preferenceCenter ?? centroidOf([...prototypes.preference]);
  const dislikeCenter = prototypes.dislikeCenter ?? centroidOf([...prototypes.dislike]);
  const constraintCenter = prototypes.constraintCenter ?? centroidOf([...prototypes.constraint]);
  const positiveCenterVector =
    prototypes.positiveCenter ??
    centroidOf([...prototypes.preference, ...prototypes.dislike, ...prototypes.constraint]);
  const negativeCenterVector = prototypes.negativeCenter ?? centroidOf(prototypes.negative);
  const candidates = semanticPreferenceCandidates(text, excludedStatements);
  for (const [i, sentence] of candidates.entries()) {
    const vector = embeddings[i];
    if (!vector) continue;
    const scores = {
      preference: unitCosine(vector, preferenceCenter),
      dislike: unitCosine(vector, dislikeCenter),
      constraint: unitCosine(vector, constraintCenter),
    } as const;
    const [kind] = Object.entries(scores).sort((a, b) => b[1] - a[1])[0] as [
      PreferenceKind,
      number,
    ];
    const positiveCenter = unitCosine(vector, positiveCenterVector);
    const negative = unitCosine(vector, negativeCenterVector);
    const margin = positiveCenter - negative;
    if (positiveCenter < 0.6 || margin < 0.04) continue;
    const key = semanticObjectKey(sentence);
    if (!key || containsSecretLike(key)) continue;
    out.push({
      preference: { kind, facet: FACET[kind], key, statement: sentence.slice(0, 240) },
      confidence: Math.min(0.68, 0.58 + margin),
      positive: positiveCenter,
      negative,
    });
  }
  return out.slice(0, 4);
}

/**
 * Life areas a preference applies to. A general personal-assistant taxonomy, matched by embedding
 * at write time (for the preference) and at plan time (for the query).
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
  entertainment:
    "Entertainment and nightlife: comedy, stand-up, theater, performances, concerts, shows, nightlife and attractions.",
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
    "Learning and education: courses, classes, studying, study methods, memorization, tutorials, simulations, immersive learning, educational technology, virtual reality, learning resources and skills.",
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

const scopeStem = (word: string) => {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) {
    w = w.slice(0, -3);
    if (w.length > 2 && w.at(-1) === w.at(-2)) w = w.slice(0, -1);
  } else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w.length > 3 && w.endsWith("e") ? w.slice(0, -1) : w;
};
const wordsOf = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map(scopeStem),
  );
const SCOPE_WORDS = PREFERENCE_SCOPE_NAMES.map((name) => wordsOf(PREFERENCE_SCOPES[name]!));

/** Scopes by shared words, for when no embedder is loaded. */
export function scopesByWords(text: string, k = 2) {
  const words = wordsOf(text);
  return PREFERENCE_SCOPE_NAMES.map((name, i) => ({
    name,
    n: [...words].filter((w) => SCOPE_WORDS[i]!.has(w)).length,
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
