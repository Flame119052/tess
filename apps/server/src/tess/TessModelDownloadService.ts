// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off abortControllerInEffect:off -- artifact progress is published synchronously from streaming download callbacks, and a download controller is aborted by a later control request rather than by the fiber that created it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  MODEL_REGISTRY,
  type ModelRegistryEntry,
  type TessModelDownloadControlRequest,
  type TessModelDownloadEvent,
  type TessModelDownloadListResponse,
  type TessModelDownloadPreflight,
  type TessModelDownloadRequest,
  type TessModelDownloadStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { downloadArtifact, freeDiskBytesForPath, setupMarginBytes } from "./ArtifactDownloader.ts";

export class TessModelNotFoundError extends Schema.TaggedError<TessModelNotFoundError>()(
  "TessModelNotFoundError",
  {
    modelId: Schema.String,
  },
) {
  override get message(): string {
    return `No registered model ${this.modelId}.`;
  }
}

export class TessModelNotDownloadableError extends Schema.TaggedError<TessModelNotDownloadableError>()(
  "TessModelNotDownloadableError",
  {
    modelId: Schema.String,
  },
) {
  override get message(): string {
    return `Model ${this.modelId} does not have downloadable HTTP artifacts.`;
  }
}

export class TessModelDownloadInsufficientSpaceError extends Schema.TaggedError<TessModelDownloadInsufficientSpaceError>()(
  "TessModelDownloadInsufficientSpaceError",
  {
    modelId: Schema.String,
    missingBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  },
) {
  override get message(): string {
    return `Not enough space: Tess needs ${(this.missingBytes / (1024 * 1024 * 1024)).toFixed(1)} more GB.`;
  }
}

export class TessModelDownloadStorageError extends Schema.TaggedError<TessModelDownloadStorageError>()(
  "TessModelDownloadStorageError",
  {
    modelId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Could not inspect free disk space for the model download.";
  }
}

export class TessModelDownloadFailedError extends Schema.TaggedError<TessModelDownloadFailedError>()(
  "TessModelDownloadFailedError",
  {
    modelId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The model download did not finish.";
  }
}

export type TessModelDownloadError =
  | TessModelNotFoundError
  | TessModelNotDownloadableError
  | TessModelDownloadInsufficientSpaceError
  | TessModelDownloadStorageError;

type RegistryArtifact = ModelRegistryEntry["artifacts"][number];
type DownloadableArtifact = RegistryArtifact & {
  readonly url: string;
  readonly sizeBytes: number;
};

const hasDownloadShape = (artifact: RegistryArtifact): artifact is DownloadableArtifact =>
  typeof artifact.url === "string" &&
  artifact.url.length > 0 &&
  typeof artifact.sizeBytes === "number" &&
  artifact.sizeBytes > 0;

const downloadableArtifacts = (
  entry: ModelRegistryEntry,
): ReadonlyArray<DownloadableArtifact> | undefined => {
  if (entry.installAdapter !== "http-artifacts" || entry.artifacts.length === 0) return undefined;
  const artifacts = entry.artifacts.filter(hasDownloadShape);
  return artifacts.length === entry.artifacts.length ? artifacts : undefined;
};

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const modelDirName = (id: string) => id.replaceAll("_", "-");
const PROGRESS_PUBLISH_MS = 150;

export class TessModelDownloadService extends Context.Service<
  TessModelDownloadService,
  {
    readonly list: Effect.Effect<TessModelDownloadListResponse>;
    readonly preflight: (
      input: TessModelDownloadRequest,
    ) => Effect.Effect<TessModelDownloadPreflight, TessModelDownloadError>;
    readonly start: (
      input: TessModelDownloadRequest,
    ) => Effect.Effect<TessModelDownloadStatus, TessModelDownloadError>;
    readonly control: (
      input: TessModelDownloadControlRequest,
    ) => Effect.Effect<TessModelDownloadStatus, TessModelDownloadError>;
    readonly events: Stream.Stream<TessModelDownloadEvent>;
  }
>()("t3/tess/TessModelDownloadService") {}

const makeService = Effect.fn("TessModelDownloadService.make")(function* (
  registry: ReadonlyArray<ModelRegistryEntry>,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const pubsub = yield* PubSub.unbounded<TessModelDownloadEvent>();
  const modelRoot = NodePath.join(serverConfig.stateDir, "tess", "models");
  const remembered = new Map<string, TessModelDownloadStatus>();
  const running = new Map<string, { controller: AbortController; lastPublishAt: number }>();

  const modelDirectory = (entry: ModelRegistryEntry) =>
    NodePath.join(modelRoot, modelDirName(entry.id));
  const artifactPath = (entry: ModelRegistryEntry, artifact: DownloadableArtifact) =>
    NodePath.join(modelDirectory(entry), artifact.relativePath);

  const fileSize = (file: string) => {
    try {
      const stat = NodeFS.statSync(file);
      return stat.isFile() ? stat.size : 0;
    } catch {
      return 0;
    }
  };

  const artifactProgress = (entry: ModelRegistryEntry, artifact: DownloadableArtifact) => {
    const destination = artifactPath(entry, artifact);
    const finalSize = fileSize(destination);
    if (finalSize === artifact.sizeBytes) {
      return { complete: true, bytesDone: artifact.sizeBytes, bytesRemaining: 0 };
    }
    const partialSize = fileSize(`${destination}.partial`);
    const bytesDone = Math.min(partialSize, artifact.sizeBytes);
    return {
      complete: false,
      bytesDone,
      bytesRemaining: Math.max(artifact.sizeBytes - bytesDone, 0),
    };
  };

  const scan = (entry: ModelRegistryEntry) => {
    const artifacts = downloadableArtifacts(entry) ?? [];
    const parts = artifacts.map((artifact) => artifactProgress(entry, artifact));
    return {
      bytesTotal: artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes, 0),
      bytesDone: parts.reduce((sum, part) => sum + part.bytesDone, 0),
      bytesRemaining: parts.reduce((sum, part) => sum + part.bytesRemaining, 0),
      complete: parts.length > 0 && parts.every((part) => part.complete),
    };
  };

  const publishStatus = (status: TessModelDownloadStatus) => {
    remembered.set(status.modelId, status);
    const event: TessModelDownloadEvent = { type: "status", download: status };
    PubSub.publishUnsafe(pubsub, event);
  };

  const readStatus = (entry: ModelRegistryEntry): TessModelDownloadStatus => {
    const current = remembered.get(entry.id);
    if (
      running.has(entry.id) &&
      current !== undefined &&
      (current.state === "downloading" || current.state === "verifying")
    ) {
      return current;
    }
    const scanNow = scan(entry);
    if (scanNow.complete) {
      return {
        modelId: entry.id,
        state: "completed",
        bytesDone: scanNow.bytesTotal,
        bytesTotal: scanNow.bytesTotal,
        detail: null,
        updatedAt: iso(Date.now()),
      };
    }
    if (
      current !== undefined &&
      (current.state === "failed" || current.state === "cancelled") &&
      !running.has(entry.id)
    ) {
      return { ...current, bytesDone: scanNow.bytesDone, bytesTotal: scanNow.bytesTotal };
    }
    if (scanNow.bytesDone > 0) {
      return {
        modelId: entry.id,
        state: "failed",
        bytesDone: scanNow.bytesDone,
        bytesTotal: scanNow.bytesTotal,
        detail: "The download was interrupted. Retry to resume it.",
        updatedAt: iso(Date.now()),
      };
    }
    return {
      modelId: entry.id,
      state: "not_started",
      bytesDone: 0,
      bytesTotal: scanNow.bytesTotal,
      detail: null,
      updatedAt: iso(Date.now()),
    };
  };

  const publishProgress = (
    entry: ModelRegistryEntry,
    state: "downloading" | "verifying",
    bytesDone: number,
    force = false,
  ) => {
    const job = running.get(entry.id);
    if (job === undefined) return;
    const now = Date.now();
    if (!force && now - job.lastPublishAt < PROGRESS_PUBLISH_MS) return;
    job.lastPublishAt = now;
    const scanNow = scan(entry);
    publishStatus({
      modelId: entry.id,
      state,
      bytesDone: Math.min(bytesDone, scanNow.bytesTotal),
      bytesTotal: scanNow.bytesTotal,
      detail: null,
      updatedAt: iso(now),
    });
  };

  const entryFor = (modelId: string) => registry.find((entry) => entry.id === modelId);

  const requireDownloadable = (modelId: string) => {
    const entry = entryFor(modelId);
    if (entry === undefined) {
      return { error: new TessModelNotFoundError({ modelId }) } as const;
    }
    if (downloadableArtifacts(entry) === undefined) {
      return { error: new TessModelNotDownloadableError({ modelId }) } as const;
    }
    return { entry } as const;
  };

  const computePreflight = Effect.fn("TessModelDownloadService.computePreflight")(function* (
    entry: ModelRegistryEntry,
  ) {
    const scanNow = scan(entry);
    const freeBytes = yield* Effect.try({
      try: () => freeDiskBytesForPath(modelDirectory(entry)),
      catch: (cause) => new TessModelDownloadStorageError({ modelId: entry.id, cause }),
    });
    const marginBytes = setupMarginBytes(scanNow.bytesTotal);
    const missingBytes = Math.max(scanNow.bytesRemaining + marginBytes - freeBytes, 0);
    return {
      modelId: entry.id,
      bytesTotal: scanNow.bytesTotal,
      bytesRemaining: scanNow.bytesRemaining,
      freeBytes,
      marginBytes,
      missingBytes,
      fits: missingBytes === 0,
    } satisfies TessModelDownloadPreflight;
  });

  const preflight = Effect.fn("TessModelDownloadService.preflight")(function* (
    input: TessModelDownloadRequest,
  ) {
    const resolved = requireDownloadable(input.modelId);
    if ("error" in resolved) return yield* resolved.error;
    return yield* computePreflight(resolved.entry);
  });

  const runDownload = Effect.fn("TessModelDownloadService.runDownload")(function* (
    entry: ModelRegistryEntry,
    signal: AbortSignal,
  ) {
    const artifacts = downloadableArtifacts(entry);
    if (artifacts === undefined) {
      return yield* new TessModelNotDownloadableError({ modelId: entry.id });
    }
    let doneBefore = 0;
    for (const artifact of artifacts) {
      if (signal.aborted) {
        return yield* new TessModelDownloadFailedError({
          modelId: entry.id,
          cause: new Error("Download cancelled."),
        });
      }
      const destination = artifactPath(entry, artifact);
      if (fileSize(destination) === artifact.sizeBytes) {
        doneBefore += artifact.sizeBytes;
        continue;
      }
      const artifactBase = doneBefore;
      yield* downloadArtifact({
        url: artifact.url,
        destPath: destination,
        sizeBytes: artifact.sizeBytes,
        sha256: artifact.sha256,
        signal,
        onProgress: (bytesDone) => publishProgress(entry, "downloading", artifactBase + bytesDone),
        onVerificationStart: () =>
          publishProgress(entry, "verifying", artifactBase + artifact.sizeBytes, true),
      }).pipe(
        Effect.mapError((cause) => new TessModelDownloadFailedError({ modelId: entry.id, cause })),
      );
      doneBefore += artifact.sizeBytes;
    }
  });

  const start = Effect.fn("TessModelDownloadService.start")(function* (
    input: TessModelDownloadRequest,
  ) {
    const resolved = requireDownloadable(input.modelId);
    if ("error" in resolved) return yield* resolved.error;
    const entry = resolved.entry;
    const current = readStatus(entry);
    if (running.has(entry.id) || current.state === "completed") return current;
    const disk = yield* computePreflight(entry);
    if (!disk.fits) {
      return yield* new TessModelDownloadInsufficientSpaceError({
        modelId: entry.id,
        missingBytes: disk.missingBytes,
      });
    }

    const controller = new AbortController();
    running.set(entry.id, { controller, lastPublishAt: 0 });
    const initial: TessModelDownloadStatus = {
      ...current,
      state: "downloading",
      detail: null,
      updatedAt: iso(Date.now()),
    };
    publishStatus(initial);
    yield* Effect.forkDetach(
      runDownload(entry, controller.signal).pipe(
        Effect.map(() => {
          if (!controller.signal.aborted) {
            const total = scan(entry).bytesTotal;
            publishStatus({
              modelId: entry.id,
              state: "completed",
              bytesDone: total,
              bytesTotal: total,
              detail: null,
              updatedAt: iso(Date.now()),
            });
          }
        }),
        Effect.catch(() =>
          Effect.sync(() => {
            if (!controller.signal.aborted) {
              const scanNow = scan(entry);
              publishStatus({
                modelId: entry.id,
                state: "failed",
                bytesDone: scanNow.bytesDone,
                bytesTotal: scanNow.bytesTotal,
                detail: "The download did not finish. Retry to resume it.",
                updatedAt: iso(Date.now()),
              });
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            const job = running.get(entry.id);
            if (job?.controller === controller) running.delete(entry.id);
          }),
        ),
      ),
    );
    return initial;
  });

  const control = Effect.fn("TessModelDownloadService.control")(function* (
    input: TessModelDownloadControlRequest,
  ) {
    const resolved = requireDownloadable(input.modelId);
    if ("error" in resolved) return yield* resolved.error;
    const entry = resolved.entry;
    if (input.action === "retry") return yield* start({ modelId: input.modelId });

    const current = readStatus(entry);
    const job = running.get(entry.id);
    job?.controller.abort();
    if (current.state !== "completed" && current.state !== "cancelled") {
      publishStatus({
        ...current,
        state: "cancelled",
        detail: "Cancelled.",
        updatedAt: iso(Date.now()),
      });
    }
    return readStatus(entry);
  });

  const list = Effect.sync(() => ({
    downloads: registry.flatMap((entry) =>
      downloadableArtifacts(entry) === undefined ? [] : [readStatus(entry)],
    ),
  }));

  return TessModelDownloadService.of({
    list,
    preflight,
    start,
    control,
    events: Stream.fromPubSub(pubsub),
  });
});

export const layer = Layer.effect(TessModelDownloadService, makeService(MODEL_REGISTRY));

export const layerTest = (registry: ReadonlyArray<ModelRegistryEntry>) =>
  Layer.effect(TessModelDownloadService, makeService(registry));
