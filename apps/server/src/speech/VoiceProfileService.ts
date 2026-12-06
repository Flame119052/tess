import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeURL from "node:url";

import {
  DEFAULT_TESS_VOICE_PROFILE_SETTINGS,
  type SpeakerAudioSource,
  type TessVoiceProfileSettings,
  type TessVoiceProfileSettingsPatch,
  type VoiceProfileClipList,
  type VoiceProfileClipListQuery,
  type VoiceProfileEvent,
  type VoiceProfileLibraryState,
  type VoiceProfileMergeRequest,
  type VoiceProfileObservation,
  type VoiceProfileRenameRequest,
  type VoiceProfileSplitRequest,
  type VoiceSpeakerMatchResult,
  VoiceModuleError,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { encodeWavPcm16 } from "@t3tools/shared/tts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { decodeSpeechPcm } from "./SpeechService.ts";
import { PythonJsonLinesProcess } from "./pythonJsonLines.ts";
import {
  classifyVoiceEmbedding,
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

const speakerSidecarPath = NodeURL.fileURLToPath(
  new URL("./sidecars/speaker_verify_sidecar.py", import.meta.url),
);

export class VoiceProfileService extends Context.Service<
  VoiceProfileService,
  {
    readonly state: Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly updateSettings: (
      patch: TessVoiceProfileSettingsPatch,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly observe: (
      pcmBytes: Uint8Array,
      source?: SpeakerAudioSource,
    ) => Effect.Effect<VoiceProfileObservation, VoiceModuleError>;
    readonly matchSpeaker: (
      pcmBytes: Uint8Array,
    ) => Effect.Effect<VoiceSpeakerMatchResult, VoiceModuleError>;
    readonly latestSpeakerMatch: Effect.Effect<VoiceSpeakerMatchResult>;
    readonly listClips: (
      query: VoiceProfileClipListQuery,
    ) => Effect.Effect<VoiceProfileClipList, VoiceModuleError>;
    readonly renameProfile: (
      profileId: string,
      request: VoiceProfileRenameRequest,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly setOwner: (
      profileId: string,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly mergeProfiles: (
      request: VoiceProfileMergeRequest,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly splitProfile: (
      profileId: string,
      request: VoiceProfileSplitRequest,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly deleteProfile: (
      profileId: string,
    ) => Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly clearAll: Effect.Effect<VoiceProfileLibraryState, VoiceModuleError>;
    readonly events: Stream.Stream<VoiceProfileEvent>;
    readonly subscribeEvents: Effect.Effect<Stream.Stream<VoiceProfileEvent>, never, Scope.Scope>;
  }
>()("t3/speech/VoiceProfileService") {}

const isVoiceModuleError = Schema.is(VoiceModuleError);

const asError = (reason: string, cause: unknown) =>
  isVoiceModuleError(cause)
    ? cause
    : new VoiceModuleError({
        module: "voice_profiles",
        reason,
        detail: cause instanceof Error ? cause.message : String(cause),
      });

const decodeUnknownJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

const asSidecarError = (cause: unknown) => {
  const error = asError("embedding", cause);
  return error.detail?.includes("ENOENT")
    ? new VoiceModuleError({
        module: "voice_profiles",
        reason: "dependency_missing",
        detail: "install uv so Tess can manage its Python speaker-embedding environment",
      })
    : error;
};

const mergeSettings = (
  current: TessVoiceProfileSettings,
  patch: TessVoiceProfileSettingsPatch,
): TessVoiceProfileSettings => ({
  enabled: patch.enabled ?? current.enabled,
  modelPath: patch.modelPath ?? current.modelPath,
  matchThreshold: patch.matchThreshold ?? current.matchThreshold,
  minSamplesForProfile: patch.minSamplesForProfile ?? current.minSamplesForProfile,
  clipRetentionDays: patch.clipRetentionDays ?? current.clipRetentionDays,
  maxClips: patch.maxClips ?? current.maxClips,
  clipMaxMs: patch.clipMaxMs ?? current.clipMaxMs,
});

const validDocument = (value: unknown): value is VoiceProfileLibraryDocument => {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Partial<VoiceProfileLibraryDocument>;
  return (
    row.version === 1 &&
    typeof row.nextProfileNumber === "number" &&
    typeof row.nextCandidateNumber === "number" &&
    typeof row.nextClipNumber === "number" &&
    Array.isArray(row.profiles) &&
    Array.isArray(row.candidates) &&
    Array.isArray(row.clips)
  );
};

const extractEmbeddingShape = (value: unknown): readonly number[] | null =>
  Array.isArray(value) && value.length >= 8 && value.every((entry) => Number.isFinite(entry))
    ? (value as readonly number[])
    : null;

const floatToInt16 = (pcm: Float32Array) => {
  const converted = new Int16Array(pcm.length);
  for (let index = 0; index < pcm.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, pcm[index] ?? 0));
    converted[index] = Math.round(sample * 32_767);
  }
  return converted;
};

const unavailableMatch = (reason: string): VoiceSpeakerMatchResult => ({
  speakerMatch: "unavailable",
  speakerProfileId: null,
  memorySubject: "unknown",
  score: null,
  observedAt: null,
  reason,
});

const clipFileNames = (library: VoiceProfileLibraryDocument, clipIds: readonly string[]) => {
  const ids = new Set(clipIds);
  return library.clips.filter((clip) => ids.has(clip.id)).map((clip) => clip.fileName);
};

type ExtractEmbedding = (
  pcm: Float32Array,
  modelPath: string,
) => Effect.Effect<readonly number[], VoiceModuleError>;

const make = Effect.fn("VoiceProfileService.make")(function* (options?: {
  readonly extractEmbedding?: ExtractEmbedding;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const clock = yield* Clock.Clock;
  const storageDir = path.join(config.stateDir, "voice", "profiles");
  const clipsDir = path.join(storageDir, "clips");
  const libraryPath = path.join(storageDir, "library.json");
  const libraryRef = yield* Ref.make<VoiceProfileLibraryDocument>(emptyVoiceProfileLibrary());
  const latestMatchRef = yield* Ref.make<VoiceSpeakerMatchResult>(unavailableMatch("not_observed"));
  const lastError = yield* Ref.make<string | null>(null);
  const pubsub = yield* PubSub.unbounded<VoiceProfileEvent>();
  const writeLock = yield* Semaphore.make(1);
  const embeddingProcesses = new Map<string, Promise<PythonJsonLinesProcess>>();

  yield* fs
    .makeDirectory(clipsDir, { recursive: true })
    .pipe(Effect.mapError((cause) => asError("storage_directory", cause)));
  const persisted = yield* fs.readFileString(libraryPath).pipe(Effect.option);
  if (persisted._tag === "Some") {
    const decoded = decodeUnknownJson(persisted.value);
    if (decoded._tag === "Some" && validDocument(decoded.value)) {
      yield* Ref.set(libraryRef, decoded.value);
    } else {
      yield* Ref.set(lastError, "Stored voice-profile library was invalid and was ignored.");
    }
  }

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const processes = await Promise.allSettled(embeddingProcesses.values());
      for (const process of processes) if (process.status === "fulfilled") process.value.close();
      embeddingProcesses.clear();
    }),
  );

  const settingsEffect = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.tessVoiceProfiles ?? DEFAULT_TESS_VOICE_PROFILE_SETTINGS),
    Effect.mapError((cause) => asError("settings_read", cause)),
  );

  const expandedModelPath = Effect.fn("VoiceProfileService.expandedModelPath")(function* (
    modelPath: string,
  ) {
    const trimmed = modelPath.trim();
    if (!trimmed) return undefined;
    return path.resolve(
      yield* expandHomePath(trimmed).pipe(
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => asError("model_path_expand", cause)),
      ),
    );
  });

  const modelStateFor = Effect.fn("VoiceProfileService.modelStateFor")(function* (
    settings: TessVoiceProfileSettings,
  ) {
    if (!settings.enabled) return { state: "disabled" as const, modelPath: undefined };
    const modelPath = yield* expandedModelPath(settings.modelPath);
    if (!modelPath) return { state: "unconfigured" as const, modelPath: undefined };
    const info = yield* fs.stat(modelPath).pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type !== "File" || Number(info.size) === 0 || !modelPath.endsWith(".onnx")) {
      return { state: "missing" as const, modelPath };
    }
    const error = yield* Ref.get(lastError);
    if (error?.startsWith("dependency_missing:"))
      return { state: "dependency_missing" as const, modelPath };
    if (error) return { state: "error" as const, modelPath };
    return { state: "ready" as const, modelPath };
  });

  const summaries = Effect.fn("VoiceProfileService.summaries")(function* (
    library: VoiceProfileLibraryDocument,
  ) {
    const settings = yield* settingsEffect;
    const model = yield* modelStateFor(settings);
    const error = yield* Ref.get(lastError);
    return {
      settings,
      modelState: model.state,
      ownerProfileId: library.ownerProfileId,
      profiles: library.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        isOwner: profile.id === library.ownerProfileId,
        sampleCount: profile.sampleCount,
        clipCount: profile.clipIds.length,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
        lastHeardAt: profile.lastHeardAt,
      })),
      candidates: library.candidates.map((candidate) => ({
        id: candidate.id,
        sampleCount: candidate.sampleCount,
        clipCount: candidate.clipIds.length,
        firstHeardAt: candidate.firstHeardAt,
        lastHeardAt: candidate.lastHeardAt,
      })),
      totalClipCount: library.clips.length,
      lastError: error,
    } satisfies VoiceProfileLibraryState;
  });

  const stateEffect = Ref.get(libraryRef).pipe(Effect.flatMap(summaries));

  const publish = Effect.fn("VoiceProfileService.publish")(function* (
    reason: VoiceProfileEvent["reason"],
    profileId?: string,
    clipId?: string,
  ) {
    const state = yield* stateEffect;
    const event: VoiceProfileEvent = {
      type: "state",
      reason,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(clipId !== undefined ? { clipId } : {}),
      state,
    };
    yield* PubSub.publish(pubsub, event);
  });

  const writeLibrary = (library: VoiceProfileLibraryDocument) =>
    writeFileStringAtomically({
      filePath: libraryPath,
      contents: `${JSON.stringify(library)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => asError("library_write", cause)),
    );

  const removeClipFiles = (fileNames: readonly string[]) =>
    Effect.forEach(
      fileNames,
      (fileName) => fs.remove(path.join(clipsDir, fileName), { force: true }),
      { concurrency: 4, discard: true },
    ).pipe(Effect.mapError((cause) => asError("clip_delete", cause)));

  const persistMutation = <A>(
    operation: string,
    reason: VoiceProfileEvent["reason"],
    mutate: (library: VoiceProfileLibraryDocument) => {
      readonly library: VoiceProfileLibraryDocument;
      readonly result: A;
      readonly deleteFileNames?: readonly string[];
      readonly profileId?: string;
      readonly clipId?: string;
    },
  ): Effect.Effect<A, VoiceModuleError> =>
    writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(libraryRef);
        const mutated = yield* Effect.try({
          try: () => mutate(current),
          catch: (cause) => asError(operation, cause),
        });
        yield* writeLibrary(mutated.library);
        yield* Ref.set(libraryRef, mutated.library);
        if (mutated.deleteFileNames && mutated.deleteFileNames.length > 0) {
          yield* removeClipFiles(mutated.deleteFileNames);
        }
        yield* publish(reason, mutated.profileId, mutated.clipId);
        return mutated.result;
      }),
    );

  const embeddingProcess = async (modelPath: string) => {
    const existing = embeddingProcesses.get(modelPath);
    if (existing) return existing;
    const started = (async () => {
      const process = PythonJsonLinesProcess.start(
        "uv",
        [
          "run",
          "--no-project",
          "--python",
          "3.11",
          "--with",
          "sherpa-onnx==1.13.2",
          "--with",
          "soundfile==0.14.0",
          "--with",
          "numpy==2.2.6",
          "python",
          speakerSidecarPath,
          "--model",
          modelPath,
        ],
        config.cwd,
      );
      await process.startup;
      return process;
    })();
    embeddingProcesses.set(modelPath, started);
    started.catch(() => embeddingProcesses.delete(modelPath));
    return started;
  };

  const defaultExtractEmbedding: ExtractEmbedding = (pcm, modelPath) =>
    Effect.tryPromise({
      try: async () => {
        const process = await embeddingProcess(modelPath);
        const pcm16 = floatToInt16(pcm);
        const response = await process.request(
          {
            cmd: "embed_pcm",
            pcm_int16_b64: Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString(
              "base64",
            ),
            sample_rate: 16_000,
          },
          10_000,
        );
        const embedding = extractEmbeddingShape(response.embedding);
        if (embedding === null) {
          throw new Error("Speaker embedding sidecar returned an invalid embedding.");
        }
        return embedding;
      },
      catch: asSidecarError,
    });

  const extractEmbedding = options?.extractEmbedding ?? defaultExtractEmbedding;

  type VoiceModelAvailability =
    | {
        readonly settings: TessVoiceProfileSettings;
        readonly unavailableReason: string;
      }
    | {
        readonly settings: TessVoiceProfileSettings;
        readonly modelPath: string;
      };

  const modelReadyOrUnavailable = Effect.fn("VoiceProfileService.modelReady")(
    function* (): Effect.fn.Return<VoiceModelAvailability, VoiceModuleError> {
      const settings = yield* settingsEffect;
      const model = yield* modelStateFor(settings);
      if (!settings.enabled) return { settings, unavailableReason: "disabled" as const };
      if (model.state !== "ready" || model.modelPath === undefined) {
        return { settings, unavailableReason: model.state };
      }
      return { settings, modelPath: model.modelPath };
    },
  );

  const decodeAndClamp = (pcmBytes: Uint8Array, clipMaxMs: number) =>
    Effect.try({
      try: () => {
        const pcm = decodeSpeechPcm(pcmBytes);
        return pcm.slice(0, Math.max(1, Math.floor((clipMaxMs / 1_000) * 16_000)));
      },
      catch: (cause) => asError("invalid_audio", cause),
    });

  type EmbeddingPreparation =
    | {
        readonly settings: TessVoiceProfileSettings;
        readonly unavailableReason: string;
      }
    | {
        readonly settings: TessVoiceProfileSettings;
        readonly modelPath: string;
        readonly pcm: Float32Array;
        readonly embedding: ReadonlyArray<number>;
      };

  const embeddingFor = Effect.fn("VoiceProfileService.embeddingFor")(function* (
    pcmBytes: Uint8Array,
  ): Effect.fn.Return<EmbeddingPreparation, VoiceModuleError> {
    const model = yield* modelReadyOrUnavailable();
    if ("unavailableReason" in model) return model;
    const pcm = yield* decodeAndClamp(pcmBytes, model.settings.clipMaxMs);
    const embedding = yield* extractEmbedding(pcm, model.modelPath).pipe(
      Effect.tapError((error) => Ref.set(lastError, error.message)),
      Effect.result,
    );
    if (embedding._tag === "Failure") {
      return { settings: model.settings, unavailableReason: "embedding_failed" as const };
    }
    yield* Ref.set(lastError, null);
    return {
      settings: model.settings,
      modelPath: model.modelPath,
      pcm,
      embedding: embedding.success,
    };
  });

  const observationUnavailable = (reason: string, observedAt: string): VoiceProfileObservation => ({
    status: reason === "disabled" ? "disabled" : "unavailable",
    reason,
    speakerMatch: "unavailable",
    speakerProfileId: null,
    memorySubject: "unknown",
    profileId: null,
    candidateId: null,
    clipId: null,
    score: null,
    createdProfile: false,
    observedAt,
  });

  const observe = Effect.fn("VoiceProfileService.observe")(function* (
    pcmBytes: Uint8Array,
    _source: SpeakerAudioSource = "unknown",
  ) {
    const prepared = yield* embeddingFor(pcmBytes);
    const observedAtMs = clock.currentTimeMillisUnsafe();
    const observedAt = DateTime.formatIso(DateTime.makeUnsafe(observedAtMs));
    if ("unavailableReason" in prepared) {
      const result = observationUnavailable(prepared.unavailableReason, observedAt);
      yield* Ref.set(latestMatchRef, {
        speakerMatch: result.speakerMatch,
        speakerProfileId: result.speakerProfileId,
        memorySubject: result.memorySubject,
        score: result.score,
        observedAt,
        reason: prepared.unavailableReason,
      });
      return result;
    }

    const wav = encodeWavPcm16(prepared.pcm, 16_000);
    const outcome = yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(libraryRef);
        const observed = yield* Effect.try({
          try: () =>
            recordVoiceProfileObservation(current, {
              embedding: prepared.embedding,
              createdAt: observedAt,
              createdAtMs: observedAtMs,
              durationMs: Math.round((prepared.pcm.length / 16_000) * 1_000),
              settings: prepared.settings,
            }),
          catch: (cause) => asError("invalid_embedding", cause),
        });
        const pruned = pruneVoiceProfileClips(observed.library, {
          nowMs: observedAtMs,
          settings: prepared.settings,
        });
        const clipPath = path.join(clipsDir, observed.clip.fileName);
        yield* fs
          .writeFile(clipPath, wav, { mode: 0o600 })
          .pipe(Effect.mapError((cause) => asError("clip_write", cause)));
        const persisted = yield* Effect.result(writeLibrary(pruned.library));
        if (persisted._tag === "Failure") {
          yield* fs.remove(clipPath, { force: true }).pipe(Effect.ignore);
          return yield* persisted.failure;
        }
        yield* Ref.set(libraryRef, pruned.library);
        const staleFileNames = clipFileNames(observed.library, pruned.prunedClipIds);
        if (staleFileNames.length > 0) yield* removeClipFiles(staleFileNames);
        return { observed, prunedClipIds: pruned.prunedClipIds };
      }),
    );

    const assignment = outcome.observed.assignment;
    const result: VoiceProfileObservation = {
      status: "recorded",
      reason: null,
      speakerMatch: assignment.speakerMatch,
      speakerProfileId: assignment.speakerProfileId,
      memorySubject: assignment.memorySubject,
      profileId: assignment.profileId,
      candidateId: assignment.candidateId,
      clipId: assignment.clipId,
      score: assignment.ownerScore,
      createdProfile: assignment.createdProfile,
      observedAt,
    };
    yield* Ref.set(latestMatchRef, {
      speakerMatch: result.speakerMatch,
      speakerProfileId: result.speakerProfileId,
      memorySubject: result.memorySubject,
      score: result.score,
      observedAt,
      reason: null,
    });
    yield* publish("observation", result.profileId ?? undefined, result.clipId ?? undefined);
    return result;
  });

  const matchSpeaker = Effect.fn("VoiceProfileService.matchSpeaker")(function* (
    pcmBytes: Uint8Array,
  ) {
    const prepared = yield* embeddingFor(pcmBytes);
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    if ("unavailableReason" in prepared) {
      const result = unavailableMatch(prepared.unavailableReason);
      yield* Ref.set(latestMatchRef, { ...result, observedAt });
      return { ...result, observedAt };
    }
    const library = yield* Ref.get(libraryRef);
    const matched = yield* Effect.try({
      try: () =>
        classifyVoiceEmbedding(library, prepared.embedding, prepared.settings.matchThreshold),
      catch: (cause) => asError("invalid_embedding", cause),
    });
    const result: VoiceSpeakerMatchResult = {
      speakerMatch: matched.speakerMatch,
      speakerProfileId: matched.speakerProfileId,
      memorySubject: matched.memorySubject,
      score: matched.score,
      observedAt,
      reason: null,
    };
    yield* Ref.set(latestMatchRef, result);
    return result;
  });

  const updateSettings = Effect.fn("VoiceProfileService.updateSettings")(function* (
    patch: TessVoiceProfileSettingsPatch,
  ) {
    const current = yield* settingsEffect;
    const next = mergeSettings(current, patch);
    yield* serverSettings
      .updateSettings({ tessVoiceProfiles: next })
      .pipe(Effect.mapError((cause) => asError("settings_update", cause)));
    if (patch.modelPath !== undefined) yield* Ref.set(lastError, null);
    const nowMs = clock.currentTimeMillisUnsafe();
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const library = yield* Ref.get(libraryRef);
        const pruned = pruneVoiceProfileClips(library, { nowMs, settings: next });
        if (pruned.prunedClipIds.length === 0) return;
        yield* writeLibrary(pruned.library);
        yield* Ref.set(libraryRef, pruned.library);
        yield* removeClipFiles(clipFileNames(library, pruned.prunedClipIds));
      }),
    );
    yield* publish("settings_updated");
    return yield* stateEffect;
  });

  const nowIso = () => DateTime.formatIso(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));

  const stateMutation = (
    operation: string,
    reason: VoiceProfileEvent["reason"],
    mutate: (library: VoiceProfileLibraryDocument) => {
      readonly library: VoiceProfileLibraryDocument;
      readonly deleteFileNames?: readonly string[];
      readonly profileId?: string;
    },
  ) =>
    persistMutation(operation, reason, (library) => {
      const mutated = mutate(library);
      return { ...mutated, result: undefined };
    }).pipe(Effect.andThen(stateEffect));

  const snapshotEvents = Stream.fromEffect(
    stateEffect.pipe(
      Effect.map((state) => ({ type: "state" as const, reason: "snapshot" as const, state })),
    ),
  ).pipe(
    Stream.catch((error) =>
      Stream.unwrap(
        Effect.logWarning("Voice profile snapshot unavailable.", { error }).pipe(
          Effect.as(Stream.empty),
        ),
      ),
    ),
  );

  return VoiceProfileService.of({
    state: stateEffect,
    updateSettings,
    observe,
    matchSpeaker,
    latestSpeakerMatch: Ref.get(latestMatchRef),
    listClips: Effect.fn("VoiceProfileService.listClips")(function* (query) {
      const library = yield* Ref.get(libraryRef);
      return {
        clips: library.clips
          .filter(
            (clip) =>
              (query.profileId === undefined || clip.profileId === query.profileId) &&
              (query.candidateId === undefined || clip.candidateId === query.candidateId),
          )
          .map((clip) => ({
            id: clip.id,
            profileId: clip.profileId,
            candidateId: clip.candidateId,
            createdAt: clip.createdAt,
            durationMs: clip.durationMs,
          })),
      } satisfies VoiceProfileClipList;
    }),
    renameProfile: Effect.fn("VoiceProfileService.renameProfile")(function* (profileId, request) {
      return yield* stateMutation("profile_rename", "profile_renamed", (library) => ({
        library: renameVoiceProfile(library, {
          profileId,
          name: request.name,
          updatedAt: nowIso(),
        }),
        profileId,
      }));
    }),
    setOwner: Effect.fn("VoiceProfileService.setOwner")(function* (profileId) {
      return yield* stateMutation("owner_change", "owner_changed", (library) => ({
        library: setVoiceProfileOwner(library, profileId),
        profileId,
      }));
    }),
    mergeProfiles: Effect.fn("VoiceProfileService.mergeProfiles")(function* (request) {
      return yield* stateMutation("profiles_merge", "profiles_merged", (library) => ({
        library: mergeVoiceProfiles(library, {
          sourceProfileId: request.sourceProfileId,
          targetProfileId: request.targetProfileId,
          updatedAt: nowIso(),
        }),
        profileId: request.targetProfileId,
      }));
    }),
    splitProfile: Effect.fn("VoiceProfileService.splitProfile")(function* (profileId, request) {
      return yield* stateMutation("profile_split", "profile_split", (library) => ({
        library: splitVoiceProfile(library, {
          profileId,
          clipIds: request.clipIds,
          ...(request.name !== undefined ? { name: request.name } : {}),
          updatedAt: nowIso(),
        }).library,
        profileId,
      }));
    }),
    deleteProfile: Effect.fn("VoiceProfileService.deleteProfile")(function* (profileId) {
      return yield* stateMutation("profile_delete", "profile_deleted", (library) => {
        const deleted = deleteVoiceProfile(library, profileId);
        return {
          library: deleted.library,
          deleteFileNames: clipFileNames(library, deleted.deletedClipIds),
          profileId,
        };
      });
    }),
    clearAll: writeLock.withPermits(1)(
      Effect.gen(function* () {
        const empty = emptyVoiceProfileLibrary();
        yield* writeLibrary(empty);
        yield* Ref.set(libraryRef, empty);
        yield* Ref.set(latestMatchRef, unavailableMatch("cleared"));
        yield* fs
          .remove(clipsDir, { recursive: true, force: true })
          .pipe(Effect.mapError((cause) => asError("clear_all", cause)));
        yield* fs
          .makeDirectory(clipsDir, { recursive: true })
          .pipe(Effect.mapError((cause) => asError("clear_all", cause)));
        yield* publish("cleared");
        return yield* stateEffect;
      }),
    ),
    events: Stream.concat(snapshotEvents, Stream.fromPubSub(pubsub)),
    subscribeEvents: Effect.map(PubSub.subscribe(pubsub), (subscription) =>
      Stream.concat(snapshotEvents, Stream.fromSubscription(subscription)),
    ),
  });
});

export const layer = Layer.effect(VoiceProfileService, make());
export const layerTest = (input?: {
  readonly settings?: Partial<TessVoiceProfileSettings>;
  readonly extractEmbedding?: ExtractEmbedding;
}) =>
  Layer.effect(
    VoiceProfileService,
    make(input?.extractEmbedding !== undefined ? { extractEmbedding: input.extractEmbedding } : {}),
  ).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        tessVoiceProfiles: { ...DEFAULT_TESS_VOICE_PROFILE_SETTINGS, ...input?.settings },
      }),
    ),
  );
