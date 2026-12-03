export type ExpressiveTone = "neutral" | "warm" | "dry_wit" | "focused" | "urgent" | "calm";

export interface SpeechSegmentPlan {
  readonly text: string;
  readonly tone: ExpressiveTone;
  readonly speedMultiplier: number;
  readonly pauseBeforeMs: number;
  readonly emphasisWords: readonly string[];
}

export interface ParsedExpressiveSpeech {
  /** Clean text safe for chat UI, logs, and non-expressive TTS (zero directive markers). */
  readonly displayText: string;
  /** Structured segment plan for Kokoro-82M prosody/speed/pause shaping or richer TTS backends. */
  readonly segments: readonly SpeechSegmentPlan[];
  readonly dominantTone: ExpressiveTone;
}

const VALID_TONES = new Set<ExpressiveTone>([
  "neutral",
  "warm",
  "dry_wit",
  "focused",
  "urgent",
  "calm",
]);

const TONE_SPEED: Record<ExpressiveTone, number> = {
  neutral: 1.0,
  warm: 0.98,
  dry_wit: 0.92,
  focused: 1.04,
  urgent: 1.12,
  calm: 0.93,
};

const EMPHASIS_TAG_RE = /<em\b[^>]*>(.*?)<\/em>/gi;
const ANY_DIRECTIVE_RE =
  /<(?:tone\s+style="[a-z_]+"|\/tone|pause\s+ms="\d{2,4}"\s*\/?|em\b[^>]*|\/em)>/gi;

/**
 * Strips all invisible expressive speech directives so visible UI text never leaks tags.
 */
export function stripExpressiveDirectives(raw: string): string {
  return raw
    .replace(EMPHASIS_TAG_RE, "$1")
    .replace(ANY_DIRECTIVE_RE, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
}

/**
 * Backend-neutral ExpressiveSpeechContract parser (Issue #6).
 * Converts inline model speech directives (`<tone style="dry_wit">`, `<pause ms="250"/>`, `<em>...</em>`)
 * into clean visible text + TTS renderer segments with speed/pause/emphasis hints.
 */
export function parseExpressiveSpeech(raw: string): ParsedExpressiveSpeech {
  const displayText = stripExpressiveDirectives(raw);
  const tokenRe = /<tone\s+style="([a-z_]+)"\s*\/?>|<\/tone>|<pause\s+ms="(\d{2,4})"\s*\/?>/gi;

  const segments: SpeechSegmentPlan[] = [];
  let activeTone: ExpressiveTone = "neutral";
  let pendingPauseMs = 0;
  let cursor = 0;

  const pushChunk = (chunk: string) => {
    const emphasisWords: string[] = [];
    const cleaned = chunk
      .replace(EMPHASIS_TAG_RE, (_m, inner: string) => {
        const trimmed = inner.trim();
        if (trimmed) emphasisWords.push(trimmed);
        return trimmed;
      })
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) return;
    segments.push({
      text: cleaned,
      tone: activeTone,
      speedMultiplier: TONE_SPEED[activeTone],
      pauseBeforeMs: pendingPauseMs,
      emphasisWords,
    });
    pendingPauseMs = 0;
  };

  for (const match of raw.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      pushChunk(raw.slice(cursor, idx));
    }
    const [full, toneStyle, pauseMs] = match;
    if (full.toLowerCase() === "</tone>") {
      activeTone = "neutral";
    } else if (toneStyle) {
      const candidate = toneStyle.toLowerCase() as ExpressiveTone;
      activeTone = VALID_TONES.has(candidate) ? candidate : "neutral";
    } else if (pauseMs) {
      pendingPauseMs = Math.min(1500, Math.max(50, Number.parseInt(pauseMs, 10)));
    }
    cursor = idx + full.length;
  }

  if (cursor < raw.length) {
    pushChunk(raw.slice(cursor));
  }

  const dominantTone = segments.find((s) => s.tone !== "neutral")?.tone ?? "neutral";

  return { displayText, segments, dominantTone };
}

/**
 * Computes Kokoro-82M synthesis parameters for one speech segment while clamping to natural bounds.
 */
export function toKokoroSegmentOptions(
  segment: SpeechSegmentPlan,
  baseSpeed = 1.0,
): { readonly text: string; readonly speed: number; readonly pauseBeforeMs: number } {
  const clampedSpeed = Number(
    Math.min(1.35, Math.max(0.75, baseSpeed * segment.speedMultiplier)).toFixed(2),
  );
  return {
    text: segment.text,
    speed: clampedSpeed,
    pauseBeforeMs: segment.pauseBeforeMs,
  };
}
