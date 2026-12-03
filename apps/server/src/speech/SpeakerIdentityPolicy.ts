// @effect-diagnostics globalDate:off - Verification results timestamp the host-side check at this pure module boundary.
export interface SpeakerProfile {
  readonly model: string;
  readonly threshold: number;
  readonly centroid: readonly number[];
  readonly enrolled_clips: number;
  readonly owner_accept_rate?: number;
  readonly stranger_accept_rate?: number;
  readonly clone_accept_rate?: number | null;
  readonly same_mic_other_person_accept_rate?: number | null;
}

export interface SpeakerVerificationResult {
  readonly isOwner: boolean;
  readonly score: number;
  readonly threshold: number;
  readonly source: "host_mic" | "remote_client" | "unknown";
  readonly checkedAt: string;
}

export type ActionSensitivity = "wake" | "read" | "standard" | "privileged" | "destructive";

export interface AuthorityDecision {
  readonly allowed: boolean;
  readonly requiresTapConfirm: boolean;
  readonly reason: string;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    throw new Error(`Embedding dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return dot / (Math.sqrt(normA * normB) + 1e-12);
}

export function scoreSpeakerEmbedding(
  embedding: readonly number[],
  profile: SpeakerProfile,
  source: SpeakerVerificationResult["source"],
): SpeakerVerificationResult {
  const score = Number(cosineSimilarity(embedding, profile.centroid).toFixed(4));
  return {
    isOwner: score >= profile.threshold,
    score,
    threshold: profile.threshold,
    source,
    checkedAt: new Date().toISOString(),
  };
}

/** Waking is never voiceprint-gated; destructive actions always require tap confirmation. */
export function evaluateVoiceAuthority(
  sensitivity: ActionSensitivity,
  verification: SpeakerVerificationResult | null,
): AuthorityDecision {
  if (sensitivity === "wake" || sensitivity === "read") {
    return { allowed: true, requiresTapConfirm: false, reason: "always_allowed" };
  }

  if (sensitivity === "standard") {
    return { allowed: true, requiresTapConfirm: false, reason: "standard_action" };
  }

  if (sensitivity === "destructive") {
    if (!verification || !verification.isOwner || verification.source !== "host_mic") {
      return {
        allowed: false,
        requiresTapConfirm: true,
        reason: "destructive_requires_owner_and_tap",
      };
    }
    return {
      allowed: false,
      requiresTapConfirm: true,
      reason: "destructive_never_voice_alone_tap_required",
    };
  }

  // privileged
  if (!verification) {
    return { allowed: false, requiresTapConfirm: true, reason: "voice_check_missing" };
  }
  if (!verification.isOwner) {
    return { allowed: false, requiresTapConfirm: true, reason: "speaker_not_owner" };
  }
  if (verification.source !== "host_mic") {
    return {
      allowed: false,
      requiresTapConfirm: true,
      reason: "remote_mic_cannot_grant_full_authority",
    };
  }
  return { allowed: true, requiresTapConfirm: false, reason: "verified_owner_on_host_mic" };
}
