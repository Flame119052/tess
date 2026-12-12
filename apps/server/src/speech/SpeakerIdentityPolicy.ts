// oxlint-disable effecttsgo/global-date -- Verification results timestamp the host-side check at this pure module boundary.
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
