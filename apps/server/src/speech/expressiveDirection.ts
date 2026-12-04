export const SUPPORTED_PARALINGUISTIC_TAGS = [
  "[sigh]",
  "[laugh]",
  "[chuckle]",
  "[gasp]",
  "[groan]",
  "[cough]",
  "[sniff]",
  "[clear throat]",
] as const;

export type ParalinguisticTag = (typeof SUPPORTED_PARALINGUISTIC_TAGS)[number];

export interface TtsRenderHints {
  readonly originalDirection: string;
  readonly normalizedDirection: string;
  readonly exaggeration: number;
  readonly rateScale: number;
  readonly leadingBeatMs: number;
  readonly trailingBeatMs: number;
  readonly tags: readonly ParalinguisticTag[];
  readonly unsupportedReason?: "no_recognized_cues";
}

const DEFAULT_EXAGGERATION = 0.5;
const DEFAULT_RATE_SCALE = 1;
const RATE_SCALE_RANGE = { min: 0.85, max: 1.2 } as const;
const EXAGGERATION_RANGE = { min: 0, max: 1 } as const;
const BEAT_MS_RANGE = { min: 0, max: 900 } as const;
const RESTRAINED_EXAGGERATION_CEILING = 0.3;
const MAX_TAGS = 2;

interface DirectionCue {
  readonly id: string;
  readonly pattern: RegExp;
  readonly exaggeration?: number;
  readonly rateScale?: number;
  readonly leadingBeatMs?: number;
  readonly trailingBeatMs?: number;
}

// Plain-language performance cues map to renderer targets, never to an emotion category.
const DIRECTION_CUES: readonly DirectionCue[] = [
  {
    id: "tired",
    pattern: /\b(?:tired|weary|wearily|drained|exhausted|worn[- ]out|sleepy)\b/gu,
    exaggeration: 0.35,
    rateScale: 0.92,
    trailingBeatMs: 150,
  },
  {
    id: "warm",
    pattern: /\b(?:warm|warmly|warmth|gentle|gently|tender|tenderly|affectionate)\b/gu,
    exaggeration: 0.55,
    rateScale: 0.98,
  },
  {
    id: "dry",
    pattern: /\b(?:dry|dryly|drily|deadpan|matter[- ]of[- ]fact)\b/gu,
    exaggeration: 0.2,
  },
  {
    id: "energetic",
    pattern:
      /\b(?:excited|excitedly|energetic|energetically|enthusiastic|enthusiastically|upbeat|lively|thrilled)\b/gu,
    exaggeration: 0.75,
    rateScale: 1.05,
  },
  {
    id: "quick",
    pattern: /\b(?:urgent|urgently|urgency|quick|quickly|fast|hurried|brisk|briskly)\b/gu,
    rateScale: 1.12,
  },
  {
    id: "unhurried",
    pattern: /\b(?:slow|slowly|unhurried|take your time|no rush|don't rush)\b/gu,
    rateScale: 0.92,
  },
  {
    id: "calm",
    pattern: /\b(?:calm|calmly|relaxed|soothing)\b/gu,
    exaggeration: 0.4,
    rateScale: 0.96,
  },
  {
    id: "careful",
    pattern: /\b(?:careful|carefully|serious|seriously|measured|deliberate|deliberately)\b/gu,
    exaggeration: 0.35,
    rateScale: 0.96,
    trailingBeatMs: 100,
  },
  {
    id: "focused",
    pattern: /\b(?:focused|steady|concise|plainly|plain)\b/gu,
    exaggeration: 0.35,
  },
  {
    id: "bright",
    pattern: /\b(?:amused|light|lighthearted|pleased|bright|playful|warmly amused)\b/gu,
    exaggeration: 0.6,
    rateScale: 1.02,
  },
  {
    id: "let-it-sit",
    pattern: /\blet (?:it|that|this) (?:sit|land|breathe|hang)\b/gu,
    trailingBeatMs: 350,
  },
  {
    id: "trailing-beat",
    pattern: /(?<!\bafter an? )\b(?:beat|beats|pause|pauses)\b(?! (?:before|first)\b)/gu,
    trailingBeatMs: 250,
  },
  {
    id: "leading-beat",
    pattern:
      /\b(?:(?:beat|pause) (?:before|first)|after an? (?:beat|pause)|hesitant|hesitantly|hesitate|hesitating)\b/gu,
    leadingBeatMs: 300,
  },
];

const RESTRAINT_PATTERN =
  /\b(?:subtle|subtly|understated|restrained|controlled|low[- ]key|underplayed|underplay it|(?:don't|do not) overdo(?: it)?|not too much)\b/gu;

const SOFTENER_PATTERN =
  /\b(?:slightly|a little|a bit|a touch|somewhat|faintly|quiet|quietly|lightly)\b/gu;

const TAG_PATTERNS: ReadonlyArray<readonly [ParalinguisticTag, RegExp]> = [
  ["[sigh]", /\bsigh(?:s|ed|ing)?\b/gu],
  ["[laugh]", /\blaugh(?:s|ed|ing)?\b/gu],
  ["[chuckle]", /\bchuckl(?:e|es|ed|ing)\b/gu],
  ["[gasp]", /\bgasp(?:s|ed|ing)?\b/gu],
  ["[groan]", /\bgroan(?:s|ed|ing)?\b/gu],
  ["[cough]", /\bcough(?:s|ed|ing)?\b/gu],
  ["[sniff]", /\bsniff(?:s|ed|ing)?\b/gu],
  ["[clear throat]", /\bclear(?:s|ed|ing)? (?:(?:his|her|their|my|the) )?throat\b/gu],
];

const NEGATION_BEFORE =
  /(?:^|[^\p{L}'])(?:not|no|never|without|less|don't|dont|do not)(?: [\p{L}']+){0,2} $/u;

export function normalizeDirection(direction: string | undefined): string {
  if (!direction) return "";
  return direction
    .normalize("NFKC")
    .replace(/[‘’ʼ]/gu, "'")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

const clampFinite = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const round2 = (value: number) => Math.round(value * 100) / 100;

export function clampExaggeration(value: number): number {
  return round2(
    clampFinite(value, EXAGGERATION_RANGE.min, EXAGGERATION_RANGE.max, DEFAULT_EXAGGERATION),
  );
}

export function clampRateScale(value: number): number {
  return round2(clampFinite(value, RATE_SCALE_RANGE.min, RATE_SCALE_RANGE.max, DEFAULT_RATE_SCALE));
}

export function clampBeatMs(value: number): number {
  return Math.round(clampFinite(value, BEAT_MS_RANGE.min, BEAT_MS_RANGE.max, 0));
}

export function isNegatedAt(normalized: string, index: number): boolean {
  return NEGATION_BEFORE.test(normalized.slice(0, index));
}

function hasUnnegatedMatch(normalized: string, pattern: RegExp): boolean {
  for (const match of normalized.matchAll(pattern)) {
    if (!isNegatedAt(normalized, match.index)) return true;
  }
  return false;
}

function matchDirectionCueIds(normalized: string): readonly string[] {
  return DIRECTION_CUES.filter((cue) => hasUnnegatedMatch(normalized, cue.pattern)).map(
    (cue) => cue.id,
  );
}

export function directionHasCue(normalizedDirection: string, cueId: string): boolean {
  const cue = DIRECTION_CUES.find((candidate) => candidate.id === cueId);
  return cue !== undefined && hasUnnegatedMatch(normalizedDirection, cue.pattern);
}

export function directionHasAnyCue(normalizedDirection: string): boolean {
  return DIRECTION_CUES.some((cue) => hasUnnegatedMatch(normalizedDirection, cue.pattern));
}

function extractParalinguisticTags(normalized: string): readonly ParalinguisticTag[] {
  return TAG_PATTERNS.filter(([, pattern]) => hasUnnegatedMatch(normalized, pattern))
    .map(([tag]) => tag)
    .slice(0, MAX_TAGS);
}

export function isRestrainedDirection(normalized: string): boolean {
  return hasUnnegatedMatch(normalized, RESTRAINT_PATTERN);
}

export function isSoftenedDirection(normalized: string): boolean {
  return hasUnnegatedMatch(normalized, SOFTENER_PATTERN);
}

const average = (values: readonly number[], fallback: number) =>
  values.length === 0 ? fallback : values.reduce((sum, value) => sum + value, 0) / values.length;

export function interpretTtsDirection(direction: string | undefined): TtsRenderHints {
  const originalDirection = direction?.trim() ?? "";
  const normalizedDirection = normalizeDirection(direction);
  const cueIds = new Set(matchDirectionCueIds(normalizedDirection));
  const cues = DIRECTION_CUES.filter((cue) => cueIds.has(cue.id));
  const tags = extractParalinguisticTags(normalizedDirection);
  const restrained = isRestrainedDirection(normalizedDirection);
  const softened = isSoftenedDirection(normalizedDirection);

  let exaggeration = average(
    cues.flatMap((cue) => (cue.exaggeration === undefined ? [] : [cue.exaggeration])),
    DEFAULT_EXAGGERATION,
  );
  let rateScale = average(
    cues.flatMap((cue) => (cue.rateScale === undefined ? [] : [cue.rateScale])),
    DEFAULT_RATE_SCALE,
  );
  if (softened) {
    exaggeration = (exaggeration + DEFAULT_EXAGGERATION) / 2;
    rateScale = (rateScale + DEFAULT_RATE_SCALE) / 2;
  }
  if (restrained) exaggeration = Math.min(exaggeration, RESTRAINED_EXAGGERATION_CEILING);

  const leadingBeatMs = cues.reduce((sum, cue) => sum + (cue.leadingBeatMs ?? 0), 0);
  const trailingBeatMs = cues.reduce((sum, cue) => sum + (cue.trailingBeatMs ?? 0), 0);
  const recognized = cues.length > 0 || tags.length > 0 || restrained || softened;

  return {
    originalDirection,
    normalizedDirection,
    exaggeration: clampExaggeration(exaggeration),
    rateScale: clampRateScale(rateScale),
    leadingBeatMs: clampBeatMs(leadingBeatMs),
    trailingBeatMs: clampBeatMs(trailingBeatMs),
    tags,
    ...(normalizedDirection && !recognized ? { unsupportedReason: "no_recognized_cues" } : {}),
  };
}
