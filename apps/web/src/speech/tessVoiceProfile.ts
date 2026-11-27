import type { ClientSettings, SpeechTranscriptionOptions } from "@t3tools/contracts";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import { TESS_WAKE_WORD_HINTS } from "@t3tools/shared/wakeWord";

/** Level gate used before calibration; the worklet level is smoothed RMS x4. */
export const DEFAULT_TESS_SPEECH_GATE = 0.08;

type TessSpeechSettings = Pick<
  ClientSettings,
  | "speechCustomWords"
  | "speechLanguage"
  | "speechRemoveFillerWords"
  | "tessVoiceProfile"
  | "tessWakeWordSensitivity"
>;

export function tessSpeechGate(settings: Pick<ClientSettings, "tessVoiceProfile">): number {
  return settings.tessVoiceProfile?.speechGate ?? DEFAULT_TESS_SPEECH_GATE;
}

export function tessWakeAliases(settings: Pick<ClientSettings, "tessVoiceProfile">) {
  return settings.tessVoiceProfile?.wakeAliases ?? [];
}

/** Same vocabulary path as dictation, plus Tess and the aliases learned for this voice. */
export function tessTranscriptionOptions(settings: TessSpeechSettings): SpeechTranscriptionOptions {
  const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
    personal: settings.speechCustomWords,
    project: [],
    hints: [...TESS_WAKE_WORD_HINTS, ...tessWakeAliases(settings)],
  });
  return {
    speechLanguage: settings.speechLanguage,
    speechTranslateToEnglish: false,
    speechCustomWords,
    ...(speechHints.length > 0 ? { speechHints: speechHints.slice(0, 8) } : {}),
    speechRemoveFillerWords: settings.speechRemoveFillerWords,
    speechSilenceFiltering: true,
  };
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
}

/**
 * Picks the level that separates this room's noise from this person's speech: a third of the
 * way from the loud end of the noise to the quiet end of their "Tess" peaks.
 */
export function computeSpeechGate(input: {
  readonly noiseLevels: readonly number[];
  readonly speechPeaks: readonly number[];
}): number {
  const noise = percentile(input.noiseLevels, 0.95);
  const speech = percentile(input.speechPeaks, 0.2);
  const gate = speech > noise ? noise + (speech - noise) / 3 : noise * 1.5;
  return Math.round(Math.min(0.3, Math.max(0.015, gate, noise * 1.25)) * 1000) / 1000;
}

let calibrating = false;

/** Calibration owns the microphone; the wake listener stands down until it finishes. */
export function setTessCalibrating(next: boolean) {
  calibrating = next;
}

export function isTessCalibrating() {
  return calibrating;
}
