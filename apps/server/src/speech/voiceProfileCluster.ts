import {
  voiceMemorySubjectFor,
  type VoiceMemorySubject,
  type VoiceSpeakerMatch,
} from "@t3tools/contracts";

export interface VoiceVectorAggregate {
  readonly centroid: readonly number[];
  readonly embeddingSum: readonly number[];
  readonly sampleCount: number;
  readonly clipIds: readonly string[];
}

export interface StoredVoiceProfile extends VoiceVectorAggregate {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastHeardAt: string;
}

export interface StoredVoiceProfileCandidate extends VoiceVectorAggregate {
  readonly id: string;
  readonly firstHeardAt: string;
  readonly lastHeardAt: string;
}

export interface StoredVoiceClip {
  readonly id: string;
  readonly profileId: string | null;
  readonly candidateId: string | null;
  readonly fileName: string;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly durationMs: number;
  readonly embedding: readonly number[];
}

export interface VoiceProfileLibraryDocument {
  readonly version: 1;
  readonly nextProfileNumber: number;
  readonly nextCandidateNumber: number;
  readonly nextClipNumber: number;
  readonly ownerProfileId: string | null;
  readonly profiles: readonly StoredVoiceProfile[];
  readonly candidates: readonly StoredVoiceProfileCandidate[];
  readonly clips: readonly StoredVoiceClip[];
}

export interface VoiceProfileObservationAssignment {
  readonly profileId: string | null;
  readonly candidateId: string | null;
  readonly clipId: string;
  readonly createdProfile: boolean;
  readonly speakerMatch: VoiceSpeakerMatch;
  readonly speakerProfileId: string | null;
  readonly ownerScore: number | null;
  readonly memorySubject: VoiceMemorySubject;
}

export interface VoiceProfileClusteringSettings {
  readonly matchThreshold: number;
  readonly minSamplesForProfile: number;
  readonly clipRetentionDays: number;
  readonly maxClips: number;
}

export const emptyVoiceProfileLibrary = (): VoiceProfileLibraryDocument => ({
  version: 1,
  nextProfileNumber: 1,
  nextCandidateNumber: 1,
  nextClipNumber: 1,
  ownerProfileId: null,
  profiles: [],
  candidates: [],
  clips: [],
});

const normalizeEmbedding = (embedding: readonly number[]): readonly number[] => {
  if (embedding.length < 8) throw new Error(`Speaker embedding is too short: ${embedding.length}`);
  let norm = 0;
  for (const value of embedding) {
    if (!Number.isFinite(value)) throw new Error("Speaker embedding contains a non-finite value");
    norm += value * value;
  }
  if (norm <= 1e-12) throw new Error("Speaker embedding is zero");
  const scale = 1 / Math.sqrt(norm);
  return embedding.map((value) => value * scale);
};

const cosineSimilarity = (a: readonly number[], b: readonly number[]): number => {
  if (a.length === 0 || a.length !== b.length) {
    throw new Error(`Embedding dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  return dot / (Math.sqrt(normA * normB) + 1e-12);
};

const normalizeSum = (sum: readonly number[]): readonly number[] => {
  try {
    return normalizeEmbedding(sum);
  } catch {
    return Array.from({ length: sum.length }, () => 0);
  }
};

const addEmbedding = <Aggregate extends VoiceVectorAggregate>(
  aggregate: Aggregate,
  embedding: readonly number[],
  clipId: string,
): Aggregate => {
  const sum = aggregate.embeddingSum.map((value, index) => value + embedding[index]!);
  return {
    ...aggregate,
    embeddingSum: sum,
    centroid: normalizeSum(sum),
    sampleCount: aggregate.sampleCount + 1,
    clipIds: [clipId, ...aggregate.clipIds],
  };
};

const subtractEmbedding = <Aggregate extends VoiceVectorAggregate>(
  aggregate: Aggregate,
  embedding: readonly number[],
  clipId: string,
): Aggregate => {
  const sampleCount = Math.max(0, aggregate.sampleCount - 1);
  const sum = aggregate.embeddingSum.map((value, index) => value - embedding[index]!);
  const hasVector = sampleCount > 0 && sum.some((value) => Math.abs(value) > 1e-9);
  return {
    ...aggregate,
    embeddingSum: hasVector ? sum : Array.from({ length: aggregate.embeddingSum.length }, () => 0),
    centroid: hasVector ? normalizeSum(sum) : [],
    sampleCount,
    clipIds: aggregate.clipIds.filter((id) => id !== clipId),
  };
};

const bestMatch = <Row extends VoiceVectorAggregate>(
  rows: readonly Row[],
  embedding: readonly number[],
): { readonly row: Row; readonly score: number } | null => {
  let best: { readonly row: Row; readonly score: number } | null = null;
  for (const row of rows) {
    if (row.centroid.length !== embedding.length) continue;
    const score = cosineSimilarity(embedding, row.centroid);
    if (best === null || score > best.score) best = { row, score };
  }
  return best;
};

const ownerSpeakerMatch = (
  library: VoiceProfileLibraryDocument,
  embedding: readonly number[],
  threshold: number,
): {
  readonly speakerMatch: VoiceSpeakerMatch;
  readonly score: number | null;
  readonly ownerProfileId: string | null;
} => {
  const owner = library.profiles.find((profile) => profile.id === library.ownerProfileId);
  if (!owner || owner.centroid.length !== embedding.length) {
    return { speakerMatch: "unavailable", score: null, ownerProfileId: null };
  }
  const score = cosineSimilarity(embedding, owner.centroid);
  return {
    speakerMatch: score >= threshold ? "matched" : "mismatched",
    score,
    ownerProfileId: owner.id,
  };
};

export function classifyVoiceEmbedding(
  library: VoiceProfileLibraryDocument,
  inputEmbedding: readonly number[],
  threshold: number,
): {
  readonly speakerMatch: VoiceSpeakerMatch;
  readonly speakerProfileId: string | null;
  readonly score: number | null;
  readonly memorySubject: VoiceMemorySubject;
} {
  const embedding = normalizeEmbedding(inputEmbedding);
  const owner = ownerSpeakerMatch(library, embedding, threshold);
  const bestProfile = bestMatch(library.profiles, embedding);
  const speakerProfileId =
    owner.speakerMatch === "matched"
      ? owner.ownerProfileId
      : bestProfile !== null && bestProfile.score >= threshold
        ? bestProfile.row.id
        : null;
  return {
    speakerMatch: owner.speakerMatch,
    speakerProfileId,
    score: owner.score,
    memorySubject: voiceMemorySubjectFor({
      speakerMatch: owner.speakerMatch,
      profileId: speakerProfileId,
    }),
  };
}

export function recordVoiceProfileObservation(
  library: VoiceProfileLibraryDocument,
  input: {
    readonly embedding: readonly number[];
    readonly createdAt: string;
    readonly createdAtMs: number;
    readonly durationMs: number;
    readonly settings: VoiceProfileClusteringSettings;
  },
): {
  readonly library: VoiceProfileLibraryDocument;
  readonly clip: StoredVoiceClip;
  readonly assignment: VoiceProfileObservationAssignment;
} {
  const embedding = normalizeEmbedding(input.embedding);
  const expectedDimension =
    library.profiles[0]?.centroid.length ??
    library.candidates[0]?.centroid.length ??
    library.clips[0]?.embedding.length;
  if (expectedDimension !== undefined && expectedDimension !== embedding.length) {
    throw new Error(`Embedding dimension mismatch: ${expectedDimension} vs ${embedding.length}`);
  }
  const clipId = `vc_${library.nextClipNumber}`;
  const clipBase = {
    id: clipId,
    fileName: `${clipId}.wav`,
    createdAt: input.createdAt,
    createdAtMs: input.createdAtMs,
    durationMs: input.durationMs,
    embedding,
  };
  const owner = ownerSpeakerMatch(library, embedding, input.settings.matchThreshold);
  const bestProfile = bestMatch(library.profiles, embedding);
  const bestCandidate = bestMatch(library.candidates, embedding);

  let nextLibrary: VoiceProfileLibraryDocument = {
    ...library,
    nextClipNumber: library.nextClipNumber + 1,
  };
  let clip: StoredVoiceClip;
  let profileId: string | null = null;
  let candidateId: string | null = null;
  let createdProfile = false;

  if (bestProfile !== null && bestProfile.score >= input.settings.matchThreshold) {
    profileId = bestProfile.row.id;
    clip = { ...clipBase, profileId, candidateId: null };
    nextLibrary = {
      ...nextLibrary,
      profiles: nextLibrary.profiles.map((profile) =>
        profile.id === profileId
          ? {
              ...addEmbedding(profile, embedding, clipId),
              updatedAt: input.createdAt,
              lastHeardAt: input.createdAt,
            }
          : profile,
      ),
      clips: [clip, ...nextLibrary.clips],
    };
  } else {
    const matchingCandidate =
      bestCandidate !== null && bestCandidate.score >= input.settings.matchThreshold
        ? bestCandidate.row
        : null;
    const candidate: StoredVoiceProfileCandidate = matchingCandidate
      ? {
          ...addEmbedding(matchingCandidate, embedding, clipId),
          lastHeardAt: input.createdAt,
        }
      : {
          id: `vcand_${nextLibrary.nextCandidateNumber}`,
          centroid: embedding,
          embeddingSum: [...embedding],
          sampleCount: 1,
          clipIds: [clipId],
          firstHeardAt: input.createdAt,
          lastHeardAt: input.createdAt,
        };
    candidateId = candidate.id;
    clip = { ...clipBase, profileId: null, candidateId };
    nextLibrary = {
      ...nextLibrary,
      nextCandidateNumber: matchingCandidate
        ? nextLibrary.nextCandidateNumber
        : nextLibrary.nextCandidateNumber + 1,
      candidates: matchingCandidate
        ? nextLibrary.candidates.map((row) => (row.id === candidate.id ? candidate : row))
        : [...nextLibrary.candidates, candidate],
      clips: [clip, ...nextLibrary.clips],
    };

    if (candidate.sampleCount >= input.settings.minSamplesForProfile) {
      const number = nextLibrary.nextProfileNumber;
      profileId = `vp_${number}`;
      candidateId = null;
      createdProfile = true;
      const profile: StoredVoiceProfile = {
        id: profileId,
        name: `Voice ${number}`,
        centroid: candidate.centroid,
        embeddingSum: candidate.embeddingSum,
        sampleCount: candidate.sampleCount,
        clipIds: candidate.clipIds,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        lastHeardAt: input.createdAt,
      };
      nextLibrary = {
        ...nextLibrary,
        nextProfileNumber: number + 1,
        profiles: [...nextLibrary.profiles, profile],
        candidates: nextLibrary.candidates.filter((row) => row.id !== candidate.id),
        clips: nextLibrary.clips.map((row) =>
          row.candidateId === candidate.id ? { ...row, profileId, candidateId: null } : row,
        ),
      };
      clip = { ...clip, profileId, candidateId: null };
    }
  }

  const speakerProfileId = profileId;
  const memorySubject = voiceMemorySubjectFor({
    speakerMatch: owner.speakerMatch,
    profileId: speakerProfileId,
  });
  return {
    library: nextLibrary,
    clip,
    assignment: {
      profileId,
      candidateId,
      clipId,
      createdProfile,
      speakerMatch: owner.speakerMatch,
      speakerProfileId,
      ownerScore: owner.score,
      memorySubject,
    },
  };
}

export function pruneVoiceProfileClips(
  library: VoiceProfileLibraryDocument,
  input: {
    readonly nowMs: number;
    readonly settings: VoiceProfileClusteringSettings;
  },
): { readonly library: VoiceProfileLibraryDocument; readonly prunedClipIds: readonly string[] } {
  const retentionMs = input.settings.clipRetentionDays * 86_400_000;
  const expired = new Set(
    library.clips
      .filter((clip) => input.nowMs - clip.createdAtMs > retentionMs)
      .map((clip) => clip.id),
  );
  const unexpiredCount = library.clips.length - expired.size;
  if (unexpiredCount > input.settings.maxClips) {
    const excess = unexpiredCount - input.settings.maxClips;
    for (const clip of [...library.clips]
      .filter((row) => !expired.has(row.id))
      .sort((left, right) => left.createdAtMs - right.createdAtMs)
      .slice(0, excess)) {
      expired.add(clip.id);
    }
  }
  if (expired.size === 0) return { library, prunedClipIds: [] };

  let candidates = library.candidates;
  for (const clip of library.clips) {
    if (!expired.has(clip.id) || clip.candidateId === null) continue;
    candidates = candidates
      .map((candidate) =>
        candidate.id === clip.candidateId
          ? subtractEmbedding(candidate, clip.embedding, clip.id)
          : candidate,
      )
      .filter((candidate) => candidate.sampleCount > 0 && candidate.clipIds.length > 0);
  }

  return {
    library: {
      ...library,
      profiles: library.profiles.map((profile) => ({
        ...profile,
        clipIds: profile.clipIds.filter((clipId) => !expired.has(clipId)),
      })),
      candidates,
      clips: library.clips.filter((clip) => !expired.has(clip.id)),
    },
    prunedClipIds: [...expired],
  };
}

const requireProfile = (library: VoiceProfileLibraryDocument, profileId: string) => {
  const profile = library.profiles.find((row) => row.id === profileId);
  if (!profile) throw new Error(`Voice profile not found: ${profileId}`);
  return profile;
};

export function renameVoiceProfile(
  library: VoiceProfileLibraryDocument,
  input: { readonly profileId: string; readonly name: string; readonly updatedAt: string },
): VoiceProfileLibraryDocument {
  requireProfile(library, input.profileId);
  return {
    ...library,
    profiles: library.profiles.map((profile) =>
      profile.id === input.profileId
        ? { ...profile, name: input.name, updatedAt: input.updatedAt }
        : profile,
    ),
  };
}

export function setVoiceProfileOwner(
  library: VoiceProfileLibraryDocument,
  profileId: string,
): VoiceProfileLibraryDocument {
  requireProfile(library, profileId);
  return { ...library, ownerProfileId: profileId };
}

export function mergeVoiceProfiles(
  library: VoiceProfileLibraryDocument,
  input: {
    readonly sourceProfileId: string;
    readonly targetProfileId: string;
    readonly updatedAt: string;
  },
): VoiceProfileLibraryDocument {
  if (input.sourceProfileId === input.targetProfileId) {
    throw new Error("Cannot merge a voice profile into itself");
  }
  const source = requireProfile(library, input.sourceProfileId);
  const target = requireProfile(library, input.targetProfileId);
  if (source.embeddingSum.length !== target.embeddingSum.length) {
    throw new Error("Cannot merge voice profiles with different embedding dimensions");
  }
  const sum = target.embeddingSum.map((value, index) => value + source.embeddingSum[index]!);
  const sampleCount = target.sampleCount + source.sampleCount;
  const merged: StoredVoiceProfile = {
    ...target,
    embeddingSum: sum,
    centroid: sampleCount > 0 ? normalizeSum(sum) : [],
    sampleCount,
    clipIds: [...target.clipIds, ...source.clipIds],
    createdAt: target.createdAt < source.createdAt ? target.createdAt : source.createdAt,
    updatedAt: input.updatedAt,
    lastHeardAt: target.lastHeardAt > source.lastHeardAt ? target.lastHeardAt : source.lastHeardAt,
  };
  const sourceWasOwner = library.ownerProfileId === source.id;
  return {
    ...library,
    ownerProfileId: sourceWasOwner ? target.id : library.ownerProfileId,
    profiles: library.profiles
      .filter((profile) => profile.id !== source.id)
      .map((profile) => (profile.id === target.id ? merged : profile)),
    clips: library.clips.map((clip) =>
      clip.profileId === source.id ? { ...clip, profileId: target.id } : clip,
    ),
  };
}

export function splitVoiceProfile(
  library: VoiceProfileLibraryDocument,
  input: {
    readonly profileId: string;
    readonly clipIds: readonly string[];
    readonly name?: string;
    readonly updatedAt: string;
  },
): { readonly library: VoiceProfileLibraryDocument; readonly newProfileId: string } {
  const source = requireProfile(library, input.profileId);
  const requested = new Set(input.clipIds);
  const moving = library.clips.filter(
    (clip) => clip.profileId === source.id && requested.has(clip.id),
  );
  if (moving.length !== requested.size) {
    throw new Error("Every split clip must belong to the source voice profile");
  }
  const diminished = moving.reduce(
    (profile, clip) => subtractEmbedding(profile, clip.embedding, clip.id),
    source,
  );
  const target: VoiceProfileLibraryDocument = {
    ...library,
    profiles: library.profiles.map((profile) => (profile.id === source.id ? diminished : profile)),
  };
  const number = target.nextProfileNumber;
  const newProfileId = `vp_${number}`;
  const sum = Array.from({ length: moving[0]!.embedding.length }, (_, index) =>
    moving.reduce((total, clip) => total + clip.embedding[index]!, 0),
  );
  const profile: StoredVoiceProfile = {
    id: newProfileId,
    name: input.name ?? `Voice ${number}`,
    embeddingSum: sum,
    centroid: normalizeSum(sum),
    sampleCount: moving.length,
    clipIds: moving.map((clip) => clip.id),
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    lastHeardAt: input.updatedAt,
  };
  return {
    newProfileId,
    library: {
      ...target,
      nextProfileNumber: number + 1,
      profiles: [
        ...target.profiles.map((row) =>
          row.id === source.id ? { ...diminished, updatedAt: input.updatedAt } : row,
        ),
        profile,
      ],
      clips: target.clips.map((clip) =>
        requested.has(clip.id) ? { ...clip, profileId: newProfileId, candidateId: null } : clip,
      ),
    },
  };
}

export function deleteVoiceProfile(
  library: VoiceProfileLibraryDocument,
  profileId: string,
): { readonly library: VoiceProfileLibraryDocument; readonly deletedClipIds: readonly string[] } {
  requireProfile(library, profileId);
  const deletedClipIds = library.clips
    .filter((clip) => clip.profileId === profileId)
    .map((clip) => clip.id);
  const deleted = new Set(deletedClipIds);
  return {
    deletedClipIds,
    library: {
      ...library,
      ownerProfileId: library.ownerProfileId === profileId ? null : library.ownerProfileId,
      profiles: library.profiles.filter((profile) => profile.id !== profileId),
      clips: library.clips.filter((clip) => !deleted.has(clip.id)),
    },
  };
}
