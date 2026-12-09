import * as Schema from "effect/Schema";

import { ModelRegistryEntryId } from "./modelRegistry.ts";

export const TESS_MODEL_DOWNLOADS_PATH = "/api/tess/model-downloads";
export const TESS_MODEL_DOWNLOAD_EVENTS_PATH = "/api/tess/model-downloads/events";
export const TESS_MODEL_DOWNLOAD_PREFLIGHT_PATH = "/api/tess/model-downloads/preflight";
export const TESS_MODEL_DOWNLOAD_CONTROL_PATH = "/api/tess/model-downloads/control";

const NonNegativeBytes = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const TessModelDownloadRequest = Schema.Struct({
  modelId: ModelRegistryEntryId,
});
export type TessModelDownloadRequest = typeof TessModelDownloadRequest.Type;

export const TessModelDownloadControlRequest = Schema.Struct({
  modelId: ModelRegistryEntryId,
  action: Schema.Literals(["cancel", "retry"]),
});
export type TessModelDownloadControlRequest = typeof TessModelDownloadControlRequest.Type;

export const TessModelDownloadState = Schema.Literals([
  "not_started",
  "downloading",
  "verifying",
  "completed",
  "failed",
  "cancelled",
]);
export type TessModelDownloadState = typeof TessModelDownloadState.Type;

export const TessModelDownloadStatus = Schema.Struct({
  modelId: ModelRegistryEntryId,
  state: TessModelDownloadState,
  bytesDone: NonNegativeBytes,
  bytesTotal: NonNegativeBytes,
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  updatedAt: Schema.String,
});
export type TessModelDownloadStatus = typeof TessModelDownloadStatus.Type;

export const TessModelDownloadPreflight = Schema.Struct({
  modelId: ModelRegistryEntryId,
  bytesTotal: NonNegativeBytes,
  bytesRemaining: NonNegativeBytes,
  freeBytes: NonNegativeBytes,
  marginBytes: NonNegativeBytes,
  missingBytes: NonNegativeBytes,
  fits: Schema.Boolean,
});
export type TessModelDownloadPreflight = typeof TessModelDownloadPreflight.Type;

export const TessModelDownloadListResponse = Schema.Struct({
  downloads: Schema.Array(TessModelDownloadStatus),
});
export type TessModelDownloadListResponse = typeof TessModelDownloadListResponse.Type;

export const TessModelDownloadResponse = Schema.Struct({
  download: TessModelDownloadStatus,
});
export type TessModelDownloadResponse = typeof TessModelDownloadResponse.Type;

export const TessModelDownloadEvent = Schema.Struct({
  type: Schema.Literals(["status"]),
  download: TessModelDownloadStatus,
});
export type TessModelDownloadEvent = typeof TessModelDownloadEvent.Type;
