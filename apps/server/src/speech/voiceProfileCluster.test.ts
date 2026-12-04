import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  deleteVoiceProfile,
  emptyVoiceProfileLibrary,
  mergeVoiceProfiles,
  pruneVoiceProfileClips,
  recordVoiceProfileObservation,
  renameVoiceProfile,
  setVoiceProfileOwner,
  splitVoiceProfile,
  type VoiceProfileLibraryDocument,
} from "./voiceProfileCluster.ts";

const settings = {
  matchThreshold: 0.75,
  minSamplesForProfile: 3,
  clipRetentionDays: 7,
  maxClips: 100,
};

const basis = (index: number, variation = 0) =>
  Array.from({ length: 8 }, (_, dimension) =>
    dimension === index ? 1 : dimension === (index + 1) % 8 ? variation : 0,
  );

const observe = (
  library: VoiceProfileLibraryDocument,
  embedding: readonly number[],
  index: number,
  createdAtMs = index * 1_000,
) =>
  recordVoiceProfileObservation(library, {
    embedding,
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(createdAtMs)),
    createdAtMs,
    durationMs: 1_000,
    settings,
  });

const observeMany = (
  library: VoiceProfileLibraryDocument,
  embedding: readonly number[],
  count: number,
  startIndex = 1,
) => {
  let current = library;
  let last;
  for (let index = 0; index < count; index += 1) {
    last = observe(current, embedding, startIndex + index, (startIndex + index) * 1_000);
    current = last.library;
  }
  return { library: current, last: last! };
};

const ownedLibrary = () => {
  const owner = observeMany(emptyVoiceProfileLibrary(), basis(0, 0.02), 3);
  const ownerProfileId = owner.last.assignment.profileId;
  expect(ownerProfileId).toBe("vp_1");
  return {
    library: setVoiceProfileOwner(owner.library, ownerProfileId!),
    ownerProfileId: ownerProfileId!,
  };
};

it("clusters repeated observations into one profile instead of duplicate candidates", () => {
  const { library, last } = observeMany(emptyVoiceProfileLibrary(), basis(0, 0.02), 5);

  expect(last.assignment.profileId).toBe("vp_1");
  expect(library.profiles).toHaveLength(1);
  expect(library.candidates).toHaveLength(0);
  expect(library.profiles[0]?.sampleCount).toBe(5);
  expect(library.profiles[0]?.clipIds).toHaveLength(5);
  expect(library.clips).toHaveLength(5);
});

it("creates the next unnamed voice only after a new voice is heard often enough", () => {
  const owned = ownedLibrary();
  let library = owned.library;

  const first = observe(library, basis(4), 10);
  library = first.library;
  expect(first.assignment.profileId).toBeNull();
  expect(first.assignment.candidateId).not.toBeNull();
  expect(library.profiles).toHaveLength(1);

  const second = observe(library, basis(4), 11);
  const third = observe(second.library, basis(4), 12);
  library = third.library;

  expect(third.assignment.createdProfile).toBe(true);
  expect(third.assignment.profileId).toBe("vp_2");
  expect(library.profiles.find((profile) => profile.id === "vp_2")?.name).toBe("Voice 2");
  expect(library.candidates).toHaveLength(0);
  expect(library.clips.filter((clip) => clip.profileId === "vp_2")).toHaveLength(3);
});

it("reports owner match, guest mismatch, and the memory subject without confusing them", () => {
  const owned = ownedLibrary();
  const ownerAgain = observe(owned.library, basis(0, 0.02), 20);
  expect(ownerAgain.assignment.speakerMatch).toBe("matched");
  expect(ownerAgain.assignment.speakerProfileId).toBe(owned.ownerProfileId);
  expect(ownerAgain.assignment.memorySubject).toBe("owner");

  const guest = observeMany(ownerAgain.library, basis(5), 3, 30);
  const guestProfileId = guest.last.assignment.profileId;
  expect(guestProfileId).toBe("vp_2");
  expect(guest.last.assignment.speakerMatch).toBe("mismatched");
  expect(guest.last.assignment.speakerProfileId).toBe(guestProfileId);
  expect(guest.last.assignment.memorySubject).toBe(`guest:${guestProfileId}`);

  const unseen = observe(guest.library, basis(7), 40);
  expect(unseen.assignment.speakerMatch).toBe("mismatched");
  expect(unseen.assignment.speakerProfileId).toBeNull();
  expect(unseen.assignment.memorySubject).toBe("unknown");
});

it("merges two profiles by moving clips and preserving owner identity on the target", () => {
  const owned = ownedLibrary();
  const guest = observeMany(owned.library, basis(5), 3, 30);
  const merged = mergeVoiceProfiles(guest.library, {
    sourceProfileId: "vp_2",
    targetProfileId: owned.ownerProfileId,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(50_000)),
  });

  expect(merged.profiles).toHaveLength(1);
  expect(merged.ownerProfileId).toBe(owned.ownerProfileId);
  expect(merged.profiles[0]?.sampleCount).toBe(6);
  expect(merged.profiles[0]?.clipIds).toHaveLength(6);
  expect(merged.clips.every((clip) => clip.profileId === owned.ownerProfileId)).toBe(true);
});

it("moves the owner marker when the owner profile is merged into another profile", () => {
  const owned = ownedLibrary();
  const guest = observeMany(owned.library, basis(5), 3, 30);
  const merged = mergeVoiceProfiles(guest.library, {
    sourceProfileId: owned.ownerProfileId,
    targetProfileId: "vp_2",
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(50_000)),
  });

  expect(merged.ownerProfileId).toBe("vp_2");
  expect(merged.profiles.map((profile) => profile.id)).toEqual(["vp_2"]);
});

it("splits selected clips into a new profile and removes their weight from the source", () => {
  const original = observeMany(emptyVoiceProfileLibrary(), basis(2, 0.02), 4);
  const moving = original.library.clips.slice(0, 2).map((clip) => clip.id);
  const split = splitVoiceProfile(original.library, {
    profileId: "vp_1",
    clipIds: moving,
    name: "Alex",
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(60_000)),
  });

  const source = split.library.profiles.find((profile) => profile.id === "vp_1");
  const target = split.library.profiles.find((profile) => profile.id === split.newProfileId);
  expect(target?.name).toBe("Alex");
  expect(source?.sampleCount).toBe(2);
  expect(target?.sampleCount).toBe(2);
  expect(source?.clipIds).toHaveLength(2);
  expect(target?.clipIds).toEqual(moving);
  expect(split.library.clips.filter((clip) => clip.profileId === split.newProfileId)).toHaveLength(
    2,
  );
});

it("renames a profile and deletes a profile with every one of its clips", () => {
  const owned = ownedLibrary();
  const renamed = renameVoiceProfile(owned.library, {
    profileId: owned.ownerProfileId,
    name: "Krish",
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(70_000)),
  });
  expect(renamed.profiles[0]?.name).toBe("Krish");

  const deleted = deleteVoiceProfile(renamed, owned.ownerProfileId);
  expect(deleted.library.profiles).toHaveLength(0);
  expect(deleted.library.ownerProfileId).toBeNull();
  expect(deleted.library.clips).toHaveLength(0);
  expect(deleted.deletedClipIds).toHaveLength(3);
});

it("prunes expired candidate clips and keeps long-term profile centroids", () => {
  const first = observe(emptyVoiceProfileLibrary(), basis(3), 1, 0);
  const prunedCandidate = pruneVoiceProfileClips(first.library, {
    nowMs: 8 * 86_400_000,
    settings,
  });
  expect(prunedCandidate.prunedClipIds).toHaveLength(1);
  expect(prunedCandidate.library.candidates).toHaveLength(0);
  expect(prunedCandidate.library.clips).toHaveLength(0);

  const profile = observeMany(emptyVoiceProfileLibrary(), basis(3), 3, 1);
  const prunedProfile = pruneVoiceProfileClips(profile.library, {
    nowMs: 8 * 86_400_000,
    settings,
  });
  expect(prunedProfile.library.clips).toHaveLength(0);
  expect(prunedProfile.library.profiles[0]?.clipIds).toHaveLength(0);
  expect(prunedProfile.library.profiles[0]?.sampleCount).toBe(3);
  expect(prunedProfile.library.profiles[0]?.centroid.length).toBeGreaterThan(0);
});
