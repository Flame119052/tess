import { splitTtsSentences } from "@t3tools/shared/tts";

import {
  directionHasAnyCue,
  directionHasCue,
  interpretTtsDirection,
  isRestrainedDirection,
  isSoftenedDirection,
} from "./expressiveDirection.ts";

export interface KokoroVoiceBlend {
  readonly voiceId: string;
  readonly weight: number;
  readonly voicePath?: string;
}

export interface KokoroRenderSegment {
  readonly text: string;
  readonly rateScale: number;
  readonly trailingSilenceMs: number;
  readonly voiceBlend?: KokoroVoiceBlend;
}

export interface KokoroRenderPlan {
  readonly direction: string;
  readonly leadingSilenceMs: number;
  readonly trailingSilenceMs: number;
  readonly segments: readonly KokoroRenderSegment[];
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const roundMs = (value: number) => Math.round(value);
const round3 = (value: number) => Math.round(value * 1000) / 1000;

const SOFTER_VOICE_BY_ID: Readonly<Record<string, string>> = {
  af_heart: "af_nova",
  af_bella: "af_nova",
  af_nova: "af_heart",
  af_sky: "af_nova",
};

const BRIGHTER_VOICE_BY_ID: Readonly<Record<string, string>> = {
  af_heart: "af_sky",
  af_bella: "af_sky",
  af_nova: "af_sky",
  af_sky: "af_bella",
};

const TERMINAL_PUNCTUATION = /[.!?…,:;\u2014]$/u;
const CLAUSE_PUNCTUATION = new Set([",", ";", ":", String.fromCharCode(0x2014)]);

const sentenceTexts = (text: string) => {
  const sentences = splitTtsSentences(text, 500);
  return sentences.length > 0 ? sentences : [text.trim()].filter(Boolean);
};

const splitClauseOnce = (sentence: string): readonly string[] => {
  const candidates: number[] = [];
  for (let index = 0; index < sentence.length - 1; index += 1) {
    const char = sentence[index]!;
    const next = sentence[index + 1]!;
    if (!CLAUSE_PUNCTUATION.has(char) || !/\s/u.test(next)) continue;
    const left = sentence.slice(0, index + 1).trim();
    const right = sentence.slice(index + 1).trim();
    if (left.length >= 10 && right.length >= 18) candidates.push(index);
  }
  if (candidates.length === 0) return [sentence.trim()];
  const middle = sentence.length / 2;
  const splitAt = candidates.reduce((best, candidate) =>
    Math.abs(candidate - middle) < Math.abs(best - middle) ? candidate : best,
  );
  return [sentence.slice(0, splitAt + 1).trim(), sentence.slice(splitAt + 1).trim()].filter(
    (part) => part.length > 0,
  );
};

const punctuationFor = (text: string, flattenEmphasis: boolean) => {
  const trimmed = text.trim();
  const flattened = flattenEmphasis ? trimmed.replace(/!+$/u, ".") : trimmed;
  return TERMINAL_PUNCTUATION.test(flattened) ? flattened : `${flattened}.`;
};

const blendFor = (input: {
  readonly voiceId: string;
  readonly bright: boolean;
  readonly soft: boolean;
  readonly restrained: boolean;
  readonly softened: boolean;
}): KokoroVoiceBlend | undefined => {
  const table = input.bright ? BRIGHTER_VOICE_BY_ID : input.soft ? SOFTER_VOICE_BY_ID : undefined;
  const voiceId = table?.[input.voiceId];
  if (!voiceId || voiceId === input.voiceId) return undefined;
  return {
    voiceId,
    weight: input.restrained || input.softened ? 0.07 : 0.12,
  };
};

export const buildKokoroDirectionPlan = (input: {
  readonly text: string;
  readonly direction?: string;
  readonly voiceId: string;
}): KokoroRenderPlan | undefined => {
  const direction = input.direction?.trim();
  const text = input.text.trim();
  if (!direction || !text) return undefined;

  const hints = interpretTtsDirection(direction);
  const normalized = hints.normalizedDirection;
  if (hints.unsupportedReason === "no_recognized_cues") return undefined;
  const has = (cueId: string) => directionHasCue(normalized, cueId);

  if (
    !directionHasAnyCue(normalized) &&
    !isRestrainedDirection(normalized) &&
    !isSoftenedDirection(normalized)
  ) {
    return undefined;
  }

  const quick = has("quick") || has("energetic");
  const careful = has("careful") || has("focused");
  const settled = has("tired") || has("calm") || has("unhurried") || has("let-it-sit") || careful;
  const hesitant = has("leading-beat");
  const warm = has("warm");
  const bright = has("bright") || has("energetic");
  const restrained = isRestrainedDirection(normalized);
  const softened = isSoftenedDirection(normalized);

  const rateScale = round3(clamp(1 + (hints.rateScale - 1) * 0.55, 0.94, 1.08));
  const baseSentencePauseMs = quick ? 35 : settled ? 130 : warm ? 90 : bright ? 65 : 70;
  const trailingSilenceMs = roundMs(
    clamp(baseSentencePauseMs + hints.trailingBeatMs * 0.55, 0, 300),
  );
  const leadingSilenceMs = roundMs(clamp(hints.leadingBeatMs * 0.6, 0, 180));
  const clausePauseMs = quick ? 30 : hesitant ? 165 : settled ? 125 : warm ? 100 : bright ? 60 : 80;
  const sentencePauseMs = roundMs(clamp(clausePauseMs * 1.15, quick ? 40 : 80, 220));
  const blend = blendFor({
    voiceId: input.voiceId,
    bright,
    soft: !bright && (warm || settled || hesitant),
    restrained,
    softened,
  });
  const flattenEmphasis = has("dry") || careful;

  const segments: KokoroRenderSegment[] = [];
  const sentences = sentenceTexts(text);
  sentences.forEach((sentence, sentenceIndex) => {
    const clauses = splitClauseOnce(sentence);
    clauses.forEach((clause, clauseIndex) => {
      const finalSentence = sentenceIndex === sentences.length - 1;
      const finalClause = clauseIndex === clauses.length - 1;
      const finalSegment = finalSentence && finalClause;
      segments.push({
        text: punctuationFor(clause, flattenEmphasis),
        rateScale,
        trailingSilenceMs: finalSegment ? 0 : finalClause ? sentencePauseMs : clausePauseMs,
        ...(blend ? { voiceBlend: blend } : {}),
      });
    });
  });

  if (segments.length === 0) return undefined;
  return {
    direction,
    leadingSilenceMs,
    trailingSilenceMs,
    segments,
  };
};

export const withKokoroBlendVoicePath = (
  plan: KokoroRenderPlan,
  voicePath: string | undefined,
): KokoroRenderPlan => ({
  ...plan,
  segments: plan.segments.map((segment) => {
    if (!segment.voiceBlend) return segment;
    if (!voicePath) {
      const { voiceBlend: _voiceBlend, ...withoutBlend } = segment;
      return withoutBlend;
    }
    return {
      ...segment,
      voiceBlend: { ...segment.voiceBlend, voicePath },
    };
  }),
});
