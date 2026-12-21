// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure usage summary builder.
import * as NodeCrypto from "node:crypto";
import {
  defaultInstanceIdForDriver,
  providerInstanceConfigEnabledFlag,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type UsageAccessRequest,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import {
  canonicalModelFilter,
  makeUsageDayFormatter,
  preAggregateFileRecords,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
  type PreAggregatedFileRollup,
} from "./usageAggregation.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import { piLaunchSessionDir } from "@t3tools/provider-pi/server/usage";
import {
  DESKTOP_HOST_SCOPE_ENV,
  hashCacheDiscriminator,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
  type TranscriptFile,
} from "./usageTranscriptReader.ts";
import {
  appendDedupedWithinFile,
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import {
  classifyFileModelFilter,
  mergePreAggregatedRollups,
  parsePersistedSummaryCache,
} from "./usageServiceHelpers.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;
const TRANSCRIPT_DIR_CONCURRENCY = 4;
const PERSIST_DEBOUNCE_MS = 2_000;
const SUMMARY_CACHE_CAPACITY = 16;
const PERSISTED_SUMMARY_LIMIT = 6;
const SUMMARY_DISK_CACHE_FILE_NAME = "usage-summary-cache-v1.json";
const FILE_ROLLUP_CONTEXT_LIMIT = 8;
const ROLLUP_APPEND_DELTA_LIMIT = 256;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);
transcriptFormats.set("grok", grokUsageFormat);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

// The retired Grok driver always resolves as disabled, so its usage follows the saved flags instead.
function grokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true)
  );
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

interface FileMeta {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly uniqueDedupeKeys: readonly string[];
  readonly hasDedupeKey: boolean;
  readonly allHaveDedupeKey: boolean;
  readonly hasInternalDuplicateKey: boolean;
  readonly hasUnresolvedTier: boolean;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
  isolatedAtCollisionVersion: number;
  isolated: boolean;
}

const fileMetaCache = new WeakMap<CachedFile, FileMeta>();

function getFileMeta(entry: CachedFile): FileMeta {
  let meta = fileMetaCache.get(entry);
  if (meta !== undefined) return meta;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = Number.NEGATIVE_INFINITY;
  let hasUnresolvedTier = false;
  let allHaveDedupeKey = true;
  let hasInternalDuplicateKey = false;
  let dedupeKeys: Set<string> | undefined;
  let singleSessionId: string | undefined;
  let sessionIdSet: Set<string> | undefined;
  let singleModelKey: string | undefined;
  let modelSeen: Set<string> | undefined;
  const models: Array<{ readonly model: string; readonly rateModel?: string }> = [];
  const visit = (records: readonly UsageRecord[]) => {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
      if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
      if (record.dedupeKey !== null) {
        if (dedupeKeys === undefined) dedupeKeys = new Set<string>();
        if (dedupeKeys.has(record.dedupeKey)) hasInternalDuplicateKey = true;
        else dedupeKeys.add(record.dedupeKey);
      } else {
        allHaveDedupeKey = false;
      }
      if (record.unresolvedServiceTierTurnId !== undefined) hasUnresolvedTier = true;
      if (record.sessionId.length > 0) {
        if (sessionIdSet !== undefined) {
          sessionIdSet.add(record.sessionId);
        } else if (singleSessionId === undefined) {
          singleSessionId = record.sessionId;
        } else if (singleSessionId !== record.sessionId) {
          sessionIdSet = new Set([singleSessionId, record.sessionId]);
        }
      }
      const modelKey =
        record.rateModel === undefined ? record.model : `${record.model}\0${record.rateModel}`;
      if (modelSeen !== undefined) {
        if (!modelSeen.has(modelKey)) {
          modelSeen.add(modelKey);
          models.push(
            record.rateModel === undefined
              ? { model: record.model }
              : { model: record.model, rateModel: record.rateModel },
          );
        }
      } else if (singleModelKey === undefined) {
        singleModelKey = modelKey;
        models.push(
          record.rateModel === undefined
            ? { model: record.model }
            : { model: record.model, rateModel: record.rateModel },
        );
      } else if (singleModelKey !== modelKey) {
        modelSeen = new Set([singleModelKey, modelKey]);
        models.push(
          record.rateModel === undefined
            ? { model: record.model }
            : { model: record.model, rateModel: record.rateModel },
        );
      }
    }
  };
  visit(entry.records);
  visit(entry.tailRecords);
  const uniqueDedupeKeys = dedupeKeys === undefined ? [] : [...dedupeKeys];
  const sessionIds =
    sessionIdSet !== undefined
      ? [...sessionIdSet]
      : singleSessionId !== undefined
        ? [singleSessionId]
        : [];
  meta = {
    minTimestampMs,
    maxTimestampMs,
    uniqueDedupeKeys,
    hasDedupeKey: uniqueDedupeKeys.length > 0,
    allHaveDedupeKey,
    hasInternalDuplicateKey,
    hasUnresolvedTier,
    models,
    sessionIds,
    isolatedAtCollisionVersion: -1,
    isolated: false,
  };
  fileMetaCache.set(entry, meta);
  return meta;
}

/** Extends a cached file's metadata with purely appended records (no base mutations, empty tails). */
function extendFileMeta(
  previous: CachedFile,
  next: CachedFile,
  appended: readonly UsageRecord[],
): FileMeta {
  const prevMeta = getFileMeta(previous);
  if (appended.length === 0) {
    const cloned: FileMeta = {
      ...prevMeta,
      isolatedAtCollisionVersion: prevMeta.isolatedAtCollisionVersion,
      isolated: prevMeta.isolated,
    };
    fileMetaCache.set(next, cloned);
    return cloned;
  }
  let minTimestampMs = prevMeta.minTimestampMs;
  let maxTimestampMs = prevMeta.maxTimestampMs;
  let hasUnresolvedTier = prevMeta.hasUnresolvedTier;
  let allHaveDedupeKey = prevMeta.allHaveDedupeKey;
  let hasInternalDuplicateKey = prevMeta.hasInternalDuplicateKey;
  const addedKeys: string[] = [];
  let newKeysSeen: Set<string> | undefined;
  let sessionIds = prevMeta.sessionIds;
  let sessionSet: Set<string> | undefined;
  let models: readonly { readonly model: string; readonly rateModel?: string }[] = prevMeta.models;
  let mutableModels: Array<{ readonly model: string; readonly rateModel?: string }> | undefined;
  let modelSet: Set<string> | undefined;

  for (let i = 0; i < appended.length; i += 1) {
    const record = appended[i]!;
    if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
    if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
    if (record.dedupeKey !== null) {
      if (newKeysSeen === undefined) newKeysSeen = new Set<string>();
      if (newKeysSeen.has(record.dedupeKey)) hasInternalDuplicateKey = true;
      else {
        newKeysSeen.add(record.dedupeKey);
        addedKeys.push(record.dedupeKey);
      }
    } else {
      allHaveDedupeKey = false;
    }
    if (record.unresolvedServiceTierTurnId !== undefined) hasUnresolvedTier = true;
    if (record.sessionId.length > 0) {
      if (sessionSet === undefined) {
        if (!sessionIds.includes(record.sessionId)) {
          sessionSet = new Set(sessionIds);
          sessionSet.add(record.sessionId);
        }
      } else {
        sessionSet.add(record.sessionId);
      }
    }
    const modelKey =
      record.rateModel === undefined ? record.model : `${record.model}\0${record.rateModel}`;
    if (modelSet === undefined) {
      const exists = models.some(
        (m) => (m.rateModel === undefined ? m.model : `${m.model}\0${m.rateModel}`) === modelKey,
      );
      if (!exists) {
        modelSet = new Set(
          models.map((m) => (m.rateModel === undefined ? m.model : `${m.model}\0${m.rateModel}`)),
        );
        modelSet.add(modelKey);
        mutableModels = [...models];
        mutableModels.push(
          record.rateModel === undefined
            ? { model: record.model }
            : { model: record.model, rateModel: record.rateModel },
        );
        models = mutableModels;
      }
    } else if (!modelSet.has(modelKey)) {
      modelSet.add(modelKey);
      mutableModels!.push(
        record.rateModel === undefined
          ? { model: record.model }
          : { model: record.model, rateModel: record.rateModel },
      );
    }
  }

  if (sessionSet !== undefined) sessionIds = [...sessionSet];
  const uniqueDedupeKeys =
    addedKeys.length === 0
      ? prevMeta.uniqueDedupeKeys
      : [...prevMeta.uniqueDedupeKeys, ...addedKeys];
  const meta: FileMeta = {
    minTimestampMs,
    maxTimestampMs,
    uniqueDedupeKeys,
    hasDedupeKey: uniqueDedupeKeys.length > 0,
    allHaveDedupeKey,
    hasInternalDuplicateKey,
    hasUnresolvedTier,
    models,
    sessionIds,
    isolatedAtCollisionVersion: -1,
    isolated: false,
  };
  fileMetaCache.set(next, meta);
  return meta;
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly {
    readonly records: readonly UsageRecord[];
    readonly cached?: CachedFile;
  }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (file.cached !== undefined) {
      if (!sharedSessionProviders.has(file.cached.provider)) continue;
      for (const sessionId of getFileMeta(file.cached).sessionIds) {
        const first = firstFile.get(sessionId);
        if (first === undefined) firstFile.set(sessionId, index);
        else if (first !== index) shared.add(sessionId);
      }
      continue;
    }
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostHome = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  const filesByProvider = new Map<UsageProviderKind, Map<string, CachedFile>>();
  const providerCacheMap = (provider: UsageProviderKind): Map<string, CachedFile> => {
    let bucket = filesByProvider.get(provider);
    if (bucket === undefined) {
      bucket = new Map();
      filesByProvider.set(provider, bucket);
    }
    return bucket;
  };
  let fileCacheVersion = 0;
  let persistedFileCacheVersion = -1;
  let dedupeCollisionVersion = 0;
  const dedupeKeyCounts = new Map<string, number>();
  const fileRollupCache = new WeakMap<CachedFile, Map<string, PreAggregatedFileRollup>>();
  // Never reference the previous CachedFile here: keep only bounded base rollups and a small delta.
  const rollupAppendSource = new WeakMap<
    CachedFile,
    {
      readonly baseRollups: Map<string, PreAggregatedFileRollup>;
      readonly appended: readonly UsageRecord[];
    }
  >();

  const removeDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const count = dedupeKeyCounts.get(key);
      if (count === undefined) continue;
      if (count <= 1) dedupeKeyCounts.delete(key);
      else {
        dedupeKeyCounts.set(key, count - 1);
        if (count === 2) dedupeCollisionVersion += 1;
      }
    }
  };
  const addDedupeKeys = (keys: readonly string[]) => {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const next = (dedupeKeyCounts.get(key) ?? 0) + 1;
      dedupeKeyCounts.set(key, next);
      if (next === 2) dedupeCollisionVersion += 1;
    }
  };
  const addDedupeCounts = (entry: CachedFile) => {
    addDedupeKeys(getFileMeta(entry).uniqueDedupeKeys);
  };
  const setFileCache = (
    filePath: string,
    entry: CachedFile,
    pureAppend?: readonly UsageRecord[],
  ) => {
    const previous = fileCache.get(filePath);
    if (
      previous !== undefined &&
      pureAppend !== undefined &&
      previous.provider === entry.provider &&
      previous.tailRecords.length === 0 &&
      entry.tailRecords.length === 0
    ) {
      // Pure append onto an existing cached file: extend metadata and dedupe counts incrementally.
      const prevMeta = getFileMeta(previous);
      const nextMeta = extendFileMeta(previous, entry, pureAppend);
      if (nextMeta.uniqueDedupeKeys.length > prevMeta.uniqueDedupeKeys.length) {
        addDedupeKeys(nextMeta.uniqueDedupeKeys.slice(prevMeta.uniqueDedupeKeys.length));
      }
      const prevRollups = fileRollupCache.get(previous);
      const prevAppend = rollupAppendSource.get(previous);
      fileRollupCache.delete(previous);
      rollupAppendSource.delete(previous);
      if (pureAppend.length === 0) {
        if (prevRollups !== undefined) fileRollupCache.set(entry, prevRollups);
        if (prevAppend !== undefined) rollupAppendSource.set(entry, prevAppend);
      } else if (prevRollups !== undefined && prevRollups.size > 0) {
        if (pureAppend.length <= ROLLUP_APPEND_DELTA_LIMIT) {
          rollupAppendSource.set(entry, {
            baseRollups: new Map(prevRollups),
            appended: pureAppend,
          });
        }
      } else if (
        prevAppend !== undefined &&
        prevAppend.appended.length + pureAppend.length <= ROLLUP_APPEND_DELTA_LIMIT
      ) {
        rollupAppendSource.set(entry, {
          baseRollups: prevAppend.baseRollups,
          appended: [...prevAppend.appended, ...pureAppend],
        });
      }
      fileCache.set(filePath, entry);
      providerCacheMap(entry.provider).set(filePath, entry);
      fileCacheVersion += 1;
      if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
      return;
    }
    if (previous !== undefined) {
      fileRollupCache.delete(previous);
      rollupAppendSource.delete(previous);
      removeDedupeCounts(previous);
      if (previous.provider !== entry.provider) {
        filesByProvider.get(previous.provider)?.delete(filePath);
        // Another provider took over this path in fileCache; invalidate the old provider's
        // freshness markers for enclosing directories so maxStaleMs cannot reuse empty cache.
        const prevPrefix = `${previous.provider}\0`;
        for (const key of lastFullScans.keys()) {
          if (
            key.startsWith(prevPrefix) &&
            isWithinDirectory(filePath, key.slice(prevPrefix.length))
          ) {
            lastFullScans.delete(key);
          }
        }
        for (const key of lastDirListings.keys()) {
          if (
            key.startsWith(prevPrefix) &&
            isWithinDirectory(filePath, key.slice(prevPrefix.length))
          ) {
            lastDirListings.delete(key);
          }
        }
      }
    }
    addDedupeCounts(entry);
    fileCache.set(filePath, entry);
    providerCacheMap(entry.provider).set(filePath, entry);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
  };
  const deleteFileCache = (filePath: string): boolean => {
    const previous = fileCache.get(filePath);
    if (previous === undefined) return false;
    fileRollupCache.delete(previous);
    rollupAppendSource.delete(previous);
    removeDedupeCounts(previous);
    fileCache.delete(filePath);
    filesByProvider.get(previous.provider)?.delete(filePath);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
    return true;
  };
  const isIsolatedCachedFile = (entry: CachedFile): boolean => {
    if (entry.tailRecords.length > 0) return false;
    const meta = getFileMeta(entry);
    if (meta.hasUnresolvedTier || meta.hasInternalDuplicateKey) return false;
    if (meta.isolatedAtCollisionVersion === dedupeCollisionVersion) return meta.isolated;
    let isolated = true;
    for (const key of meta.uniqueDedupeKeys) {
      if (dedupeKeyCounts.get(key) !== 1) {
        isolated = false;
        break;
      }
    }
    meta.isolated = isolated;
    meta.isolatedAtCollisionVersion = dedupeCollisionVersion;
    return isolated;
  };

  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  let hasResolvedRecords = false;
  const correctedRecord = (record: UsageRecord) =>
    hasResolvedRecords ? (resolvedRecords.get(record) ?? record) : record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    hasResolvedRecords && records.some((record) => resolvedRecords.has(record))
      ? records.map(correctedRecord)
      : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  // Recent completed disk scans per transcript directory (widest + latest) for `maxStaleMs` reuse.
  const lastFullScans = new Map<
    string,
    Array<{ readonly scannedAtMs: number; readonly windowStartMs: number }>
  >();
  // Recent full directory stat snapshots so widening a window within `maxStaleMs` skips re-walking disk.
  const lastDirListings = new Map<
    string,
    {
      readonly listedAtMs: number;
      readonly allFiles: readonly TranscriptFile[];
      readonly walked: readonly string[];
    }
  >();
  let lastScanReaderFreshAtMs = 0;
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const recordFullScan = (source: TranscriptSource, windowStartMs: number, scannedAtMs: number) => {
    const key = coverageKey(source);
    const current = lastFullScans.get(key) ?? [];
    // Drop entries superseded by this scan (narrower or equal window, older timestamp) and cap history.
    const kept = current.filter((entry) => entry.windowStartMs < windowStartMs).slice(-31);
    kept.push({ scannedAtMs, windowStartMs });
    lastFullScans.set(key, kept);
  };
  const freshFullScanAtMs = (
    source: TranscriptSource,
    windowStartMs: number,
    nowMs: number,
    maxStaleMs: number,
  ): number | undefined => {
    const entries = lastFullScans.get(coverageKey(source));
    if (entries === undefined) return undefined;
    let newest: number | undefined;
    for (const entry of entries) {
      if (entry.windowStartMs <= windowStartMs && nowMs - entry.scannedAtMs <= maxStaleMs) {
        if (newest === undefined || entry.scannedAtMs > newest) newest = entry.scannedAtMs;
      }
    }
    return newest;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const summaryCachePath = path.join(config.stateDir, SUMMARY_DISK_CACHE_FILE_NAME);
  const statFingerprint = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info) => ({
        size: Number(info.size),
        mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catchCause(() => Effect.succeed({ size: 0, mtimeMs: 0 })),
    );
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesVersion = 0;
  let ratesDataVersion = 0;
  let ratesDocumentHash = "";
  let ratesDocumentRef: unknown = undefined;
  let persistedRatesVersion = 0;
  let ratesFileUpdatedSinceBoot = false;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  let backgroundRatesRefreshRunning = false;
  const ratesLock = yield* Semaphore.make(1);

  const hashRatesDocument = (document: unknown): string => {
    try {
      return NodeCrypto.createHash("sha256")
        .update(JSON.stringify(document) ?? "")
        .digest("hex");
    } catch {
      return "";
    }
  };

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeUnknownJson(raw)),
      Effect.map((parsed) => {
        if (typeof parsed !== "object" || parsed === null) return;
        const record = parsed as Record<string, unknown>;
        const fetchedAtMs = record["fetchedAtMs"];
        if (typeof fetchedAtMs !== "number" || !Number.isFinite(fetchedAtMs)) return;
        const table = parseRateTable(record["document"]);
        if (table.size === 0) return;
        rates = table;
        ratesDocumentRef = record["document"];
        ratesDocumentHash = "";
        ratesDataVersion += 1;
        ratesVersion += 1;
        persistedRatesVersion = ratesVersion;
        ratesFetchedAtMs = fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const fetchAndSaveRates = Effect.fn("UsageService.fetchAndSaveRates")(function* () {
    const now = yield* Clock.currentTimeMillis;
    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    if (ratesDocumentHash === "" && ratesDocumentRef !== undefined) {
      ratesDocumentHash = hashRatesDocument(ratesDocumentRef);
    }
    const nextHash = hashRatesDocument(fetched.document);
    rates = fetched.parsed;
    ratesDocumentRef = fetched.document;
    if (nextHash !== ratesDocumentHash || ratesDataVersion === 0) {
      ratesDocumentHash = nextHash;
      ratesDataVersion += 1;
    }
    ratesVersion += 1;
    ratesFileUpdatedSinceBoot = true;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    const savedRatesVersion = ratesVersion;
    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.tap(() =>
        Effect.sync(() => {
          persistedRatesVersion = savedRatesVersion;
        }),
      ),
      Effect.ignoreCause,
    );
  });

  const ensureRates = Effect.fn("UsageService.ensureRates")(function* (force: boolean) {
    yield* loadSavedRates;
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    // When cached rates are already available, refresh stale tables in the background so a slow
    // GitHub fetch never stalls Usage tab loads; forced refreshes and cold starts still await.
    if (!force && rates.size > 0) {
      ratesStatus = "cached";
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (backgroundRatesRefreshRunning) return Effect.void;
          backgroundRatesRefreshRunning = true;
          return ratesLock
            .withPermit(
              Effect.gen(function* () {
                const insideNow = yield* Clock.currentTimeMillis;
                if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < RATES_TTL_MS) {
                  return;
                }
                if (
                  ratesLastFailedAtMs !== null &&
                  insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
                ) {
                  return;
                }
                yield* fetchAndSaveRates();
              }),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  backgroundRatesRefreshRunning = false;
                }),
              ),
              Effect.forkIn(serviceScope),
              Effect.asVoid,
            );
        }),
      );
      return;
    }

    yield* ratesLock.withPermit(
      Effect.gen(function* () {
        const insideNow = yield* Clock.currentTimeMillis;
        if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < maxAgeMs) return;
        if (
          ratesLastFailedAtMs !== null &&
          insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
        ) {
          return;
        }
        yield* fetchAndSaveRates();
      }),
    );
  });

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with RATES_REFRESH_FLOOR_MS between attempts. When rates are already loaded, this runs
  // in the background so an unlisted/local/preview model never stalls Usage tab reads on a restart.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted: string[] = [];
    for (const model of models) {
      if (!checkedUnlistedModels.has(model) && isUnlistedModel(rates, model)) {
        unlisted.push(model);
      }
    }
    if (unlisted.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < RATES_REFRESH_FLOOR_MS) {
      for (const model of unlisted) checkedUnlistedModels.add(model);
      return;
    }
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) {
      return;
    }
    if (rates.size > 0) {
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (backgroundRatesRefreshRunning) return Effect.void;
          backgroundRatesRefreshRunning = true;
          return ratesLock
            .withPermit(
              Effect.gen(function* () {
                const insideNow = yield* Clock.currentTimeMillis;
                if (
                  ratesFetchedAtMs === null ||
                  insideNow - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS
                ) {
                  if (
                    ratesLastFailedAtMs === null ||
                    insideNow - ratesLastFailedAtMs >= RATES_REFRESH_FLOOR_MS
                  ) {
                    yield* fetchAndSaveRates();
                  }
                }
                const afterNow = yield* Clock.currentTimeMillis;
                if (
                  ratesFetchedAtMs !== null &&
                  afterNow - ratesFetchedAtMs < RATES_REFRESH_FLOOR_MS
                ) {
                  for (const model of unlisted) checkedUnlistedModels.add(model);
                }
              }),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  backgroundRatesRefreshRunning = false;
                }),
              ),
              Effect.forkIn(serviceScope),
              Effect.asVoid,
            );
        }),
      );
      return;
    }
    yield* ensureRates(true);
    const afterNow = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || afterNow - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Only enabled instances, and only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId) &&
      !settings.removedProviderInstanceIds.includes(defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          resolveProviderInstanceEnabled(instance) &&
          (access === "allowed"
            ? instance.usageAccess === "allowed"
            : instance.usageAccess === undefined),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          stateDir: config.stateDir,
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  const hasUnaskedInstances = (
    driver: ProviderDriver<unknown, unknown, unknown>,
    settings: ServerSettingsValue,
  ): boolean => {
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    let sawDefault = false;
    for (const [id, instance] of Object.entries(settings.providerInstances)) {
      if (id === defaultId) sawDefault = true;
      if (
        instance.driver === driver.driverKind &&
        resolveProviderInstanceEnabled(instance) &&
        instance.usageAccess === undefined
      ) {
        return true;
      }
    }
    return (
      !sawDefault &&
      driver.metadata.hasDefaultInstance !== false &&
      !settings.removedProviderInstanceIds.includes(defaultId) &&
      resolveProviderInstanceEnabled({ driver: driver.driverKind })
    );
  };

  // Enabled instances nobody has answered for yet. Finding a transcript folder only resolves paths.
  const accessRequests = Effect.fn("UsageService.accessRequests")(function* (
    settings: ServerSettingsValue,
  ) {
    const driversWithUnasked = BUILT_IN_USAGE_DRIVERS.filter(
      (driver) => driver.usage !== undefined && hasUnaskedInstances(driver, settings),
    );
    if (driversWithUnasked.length === 0) return [] as Array<UsageAccessRequest>;
    const perDriver = yield* Effect.forEach(
      driversWithUnasked,
      (driver) =>
        Effect.gen(function* () {
          const reader = driver.usage!;
          const instances = yield* usageInstances(driver, settings, "unasked");
          if (instances.length === 0) return [] as Array<UsageAccessRequest>;
          return yield* Effect.forEach(
            instances,
            (instance) =>
              Effect.gen(function* () {
                const paths =
                  reader.kind === "transcripts"
                    ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap(
                        (entry) => (entry.refreshing ? [] : [entry.dir]),
                      )
                    : [];
                return {
                  instanceId: instance.instanceId,
                  driver: driver.driverKind,
                  provider: reader.provider,
                  paths,
                } satisfies UsageAccessRequest;
              }),
            { concurrency: "unbounded" },
          );
        }),
      { concurrency: "unbounded" },
    );
    return perDriver.flat();
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    const [readerSources, grokDirectories] = yield* Effect.all(
      [
        Effect.forEach(
          transcriptReaders,
          ({ driver, reader }) =>
            Effect.gen(function* () {
              const instances = yield* usageInstances(driver, settings);
              if (instances.length === 0) {
                return {
                  provider: reader.provider,
                  format: reader.format,
                  directories: [] as ReadonlyArray<{
                    readonly dir: string;
                    readonly fileName?: string;
                    readonly refreshing?: true;
                  }>,
                };
              }
              const directories = yield* Effect.forEach(
                instances,
                (instance) => reader.directories(instance, { awaitRefresh }),
                { concurrency: "unbounded" },
              );
              return {
                provider: reader.provider,
                format: reader.format,
                directories: directories.flat(),
              };
            }),
          { concurrency: "unbounded" },
        ),
        // The retired ACP driver still has transcripts on disk. Honor existing usage grants.
        Effect.forEach(
          Object.values(settings.providerInstances).filter(
            (instance) =>
              instance.driver === "grok" &&
              instance.usageAccess === "allowed" &&
              grokInstanceEnabled(instance),
          ),
          (instance) =>
            Effect.gen(function* () {
              const environment = yield* mergeProviderInstanceEnvironment(
                instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
                hostEnvironment,
              );
              const home = yield* HostProcess.HomeDirectory;
              return {
                dir: path.resolve(
                  expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
                  "sessions",
                ),
                fileName: "updates.jsonl",
              };
            }),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    const sources: ReadonlyArray<{
      readonly provider: UsageProviderKind;
      readonly format: TranscriptUsageFormat<unknown>;
      readonly directories: ReadonlyArray<{
        readonly dir: string;
        readonly fileName?: string;
        readonly refreshing?: true;
      }>;
    }> = [
      ...readerSources,
      { provider: "grok" as const, format: grokUsageFormat, directories: grokDirectories },
    ];
    const flatCandidates: Array<{
      readonly provider: UsageProviderKind;
      readonly format: TranscriptUsageFormat<unknown>;
      readonly directory: string;
      readonly fileName?: string;
      readonly refreshing?: true;
    }> = [];
    for (const { provider, format, directories } of sources) {
      for (const { dir: directory, fileName, refreshing } of directories) {
        flatCandidates.push({
          provider,
          format,
          directory,
          ...(fileName === undefined ? {} : { fileName }),
          ...(refreshing === undefined ? {} : { refreshing }),
        });
      }
    }
    const resolvedEntries = yield* Effect.forEach(
      flatCandidates,
      (candidate) => {
        if (candidate.refreshing) {
          return Effect.succeed({
            ...candidate,
            dir: candidate.directory,
            currentVolumeId: "",
            sourceId: undefined as string | undefined,
          });
        }
        const sourceKey = candidate.provider + "\0" + candidate.directory;
        const previous = sourceCache.get(sourceKey);
        return fileSystem.realPath(candidate.directory).pipe(
          Effect.orElseSucceed(() => previous?.dir ?? candidate.directory),
          Effect.flatMap((dir) =>
            Effect.all([Effect.promise(() => readDirectoryVolumeId(dir)), physicalSourceId(dir)], {
              concurrency: 2,
            }).pipe(
              Effect.map(([currentVolumeId, sourceId]) => ({
                ...candidate,
                dir,
                currentVolumeId,
                sourceId,
              })),
            ),
          ),
        );
      },
      { concurrency: "unbounded" },
    );
    for (const {
      provider,
      format,
      directory,
      fileName,
      refreshing,
      dir,
      currentVolumeId,
      sourceId,
    } of resolvedEntries) {
      if (refreshing) {
        const key = `${provider}\0${directory}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
        continue;
      }
      const sourceKey = provider + "\0" + directory;
      const previous = sourceCache.get(sourceKey);
      const needsHistoryCheck =
        previous?.dir === dir &&
        previous.volumeId !== "" &&
        currentVolumeId !== "" &&
        previous.volumeId !== currentVolumeId;
      const providerFiles = needsHistoryCheck ? filesByProvider.get(provider) : undefined;
      let hasRetainedHistory = false;
      if (providerFiles !== undefined) {
        for (const [filePath, entry] of providerFiles) {
          if (
            entry.mtimeMs >= retentionCutoffMs &&
            (entry.records.length + entry.tailRecords.length > 0 ||
              entry.malformedRecords.length > 0) &&
            isWithinDirectory(filePath, dir)
          ) {
            hasRetainedHistory = true;
            break;
          }
        }
      }
      const volumeId =
        previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
          ? previous.volumeId || currentVolumeId
          : currentVolumeId;
      if (previous?.dir !== dir || previous.volumeId !== volumeId) {
        sourceCache.set(sourceKey, { dir, volumeId });
        cacheDirty = true;
      }
      const key = `${provider}\0${dir}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dirs.push({
        provider,
        format,
        dir,
        volumeId,
        ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
        ...(fileName === undefined ? {} : { fileName }),
      });
    }
    return { dirs, pending };
  });

  let scanCacheLoaded = false;
  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeUnknownJson(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) {
        scanCacheLoaded = true;
        return;
      }
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [filePath, entry] of decoded) {
        const meta = getFileMeta(entry);
        if (meta.uniqueDedupeKeys.length > 0) addDedupeKeys(meta.uniqueDedupeKeys);
        fileCache.set(filePath, entry);
        providerCacheMap(entry.provider).set(filePath, entry);
      }
      fileCacheVersion += decoded.size;
      if (current && !cacheDirty) persistedFileCacheVersion = fileCacheVersion;
      scanCacheLoaded = true;
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  interface PersistedSummaryEntry {
    readonly summary: UsageSummary;
    readonly ratesVersion: number;
    readonly fileCacheVersion: number;
    readonly fromDisk?: boolean;
  }

  const persistedSummaries = new Map<string, PersistedSummaryEntry>();
  let summaryCacheDirty = false;
  let scanCacheChangedSinceBoot = false;
  let persistedSummaryMeta: {
    readonly scanCacheSize: number;
    readonly scanCacheMtimeMs: number;
    readonly ratesCacheSize: number;
    readonly ratesCacheMtimeMs: number;
  } | null = null;

  const SAFE_USAGE_ENV_KEYS = new Set([
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "HOME",
    "USERPROFILE",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "GROK_HOME",
    "OPENCODE_DATA_DIR",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
    "MINIMAX_PROFILE",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "ANTIGRAVITY_DATA_DIR",
    "MUSE_HOME",
    "MUSE_CHANNEL",
    "VIBE_HOME",
    "DEVIN_DATA_DIR",
    "DEVIN_SESSIONS_DIR",
    "CURSOR_CONFIG_DIR",
  ]);
  const HASHED_HOST_ENV_KEYS = [
    ...SAFE_USAGE_ENV_KEYS,
    "PATH",
    "CURSOR_API_KEY",
    "T3CODE_HOST_ID",
    DESKTOP_HOST_SCOPE_ENV,
  ] as const;
  const normalizeEnvName = (name: string) => (hostPlatform === "win32" ? name.toUpperCase() : name);
  const hostEnvLookup =
    hostPlatform === "win32"
      ? new Map(Object.entries(hostEnvironment).map(([name, value]) => [name.toUpperCase(), value]))
      : undefined;
  const readHostEnv = (name: string): string | null => {
    const value =
      hostEnvLookup !== undefined ? hostEnvLookup.get(name.toUpperCase()) : hostEnvironment[name];
    return typeof value === "string" ? value : null;
  };
  // Hash effective host env together so PATH/secrets never hit disk while host changes invalidate snapshots.
  const hostEnvDigest = `sha256:${hashCacheDiscriminator(
    encodeUsageRecordKey([
      hostPlatform,
      hostHome,
      hostId,
      hostScope ?? null,
      HASHED_HOST_ENV_KEYS.map((name) => [name, readHostEnv(name)]),
    ]),
  )}`;

  const effectiveInstanceEntries = (settings: ServerSettingsValue) => {
    const entries: Array<readonly [string, ProviderInstanceConfig, boolean]> = Object.entries(
      settings.providerInstances,
    ).map(([id, instance]) => [id, instance, true] as const);
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      if (driver.metadata.hasDefaultInstance === false) continue;
      const defaultId = defaultInstanceIdForDriver(driver.driverKind);
      if (Object.hasOwn(settings.providerInstances, defaultId)) continue;
      if (settings.removedProviderInstanceIds.includes(defaultId)) continue;
      entries.push([defaultId, { driver: driver.driverKind }, false] as const);
    }
    return entries;
  };

  const persistedSummarySettings = (settings: ServerSettingsValue) => ({
    hostEnv: hostEnvDigest,
    usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
    usagePriceOverrides: settings.usagePriceOverrides,
    usageModelAliases: settings.usageModelAliases,
    providerInstances: effectiveInstanceEntries(settings)
      .map(([id, instance, configured]) => {
        const instanceConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : undefined;
        const safeEnvMap = new Map<string, string | null>();
        for (const variable of instance.environment ?? []) {
          const normalizedName = normalizeEnvName(variable.name);
          const isHashedPath = normalizedName === "PATH";
          if (!SAFE_USAGE_ENV_KEYS.has(normalizedName) && !isHashedPath) continue;
          // Like mergeProviderInstanceEnvironment, an unresolved secret reference unsets the name.
          if (typeof variable.value !== "string") {
            safeEnvMap.set(normalizedName, null);
            continue;
          }
          const encodedValue =
            variable.sensitive || isHashedPath
              ? `sha256:${hashCacheDiscriminator(variable.value)}`
              : variable.value;
          safeEnvMap.set(normalizedName, encodedValue);
        }
        const safeEnv = [...safeEnvMap.entries()].sort(([a], [b]) => a.localeCompare(b));
        const piSessionDir =
          instance.driver === "pi" && typeof instanceConfig?.["launchArgs"] === "string"
            ? (piLaunchSessionDir(instanceConfig["launchArgs"]) ?? null)
            : null;
        const cursorKeyVar =
          instance.driver === "cursor"
            ? instance.environment?.findLast(
                (variable) => normalizeEnvName(variable.name) === "CURSOR_API_KEY",
              )
            : undefined;
        const cursorKey = typeof cursorKeyVar?.value === "string" ? cursorKeyVar.value.trim() : "";
        // An unresolved secret unsets the name instead of inheriting it, so it needs its own key.
        const cursorAccountDiscriminator =
          cursorKeyVar !== undefined && typeof cursorKeyVar.value !== "string"
            ? "unresolved"
            : cursorKey.length > 0
              ? `sha256:${hashCacheDiscriminator(cursorKey)}`
              : null;
        return [
          id,
          instance.driver,
          configured,
          instance.driver === "grok"
            ? grokInstanceEnabled(instance)
            : resolveProviderInstanceEnabled(instance),
          instance.usageAccess ?? null,
          typeof instanceConfig?.["setupMode"] === "string" ? instanceConfig["setupMode"] : null,
          typeof instanceConfig?.["homePath"] === "string" ? instanceConfig["homePath"] : null,
          typeof instanceConfig?.["binaryPath"] === "string" ? instanceConfig["binaryPath"] : null,
          piSessionDir,
          cursorAccountDiscriminator,
          safeEnv,
        ] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  });

  const persistedSummarySettingsCache = new WeakMap<ServerSettingsValue, string>();
  const usageSettingsKeyCache = new WeakMap<ServerSettingsValue, string>();

  const persistedSummarySettingsJson = (settings: ServerSettingsValue): string => {
    let cached = persistedSummarySettingsCache.get(settings);
    if (cached !== undefined) return cached;
    cached = JSON.stringify(persistedSummarySettings(settings));
    persistedSummarySettingsCache.set(settings, cached);
    return cached;
  };

  /** In-memory cache discriminator covering only usage-relevant settings so unrelated UI/MCP changes keep caches warm. */
  const usageSettingsKey = (settings: ServerSettingsValue): string => {
    let cached = usageSettingsKeyCache.get(settings);
    if (cached !== undefined) return cached;
    cached = JSON.stringify({
      hostEnv: hostEnvDigest,
      usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
      usagePriceOverrides: settings.usagePriceOverrides,
      usageModelAliases: settings.usageModelAliases,
      providerInstances: effectiveInstanceEntries(settings)
        .map(([id, instance, configured]) => {
          const envMap = new Map<string, string | null>();
          for (const variable of instance.environment ?? []) {
            const normalizedName = normalizeEnvName(variable.name);
            if (typeof variable.value !== "string") {
              envMap.set(normalizedName, null);
              continue;
            }
            envMap.set(
              normalizedName,
              variable.sensitive
                ? `sha256:${hashCacheDiscriminator(variable.value)}`
                : variable.value,
            );
          }
          const env = [...envMap.entries()].sort(([a], [b]) => a.localeCompare(b));
          return [
            id,
            instance.driver,
            configured,
            instance.driver === "grok"
              ? grokInstanceEnabled(instance)
              : resolveProviderInstanceEnabled(instance),
            instance.usageAccess ?? null,
            instance.config ?? null,
            env,
          ] as const;
        })
        .sort(([a], [b]) => a.localeCompare(b)),
    });
    usageSettingsKeyCache.set(settings, cached);
    return cached;
  };

  const persistedSummaryKey = (input: UsageSummaryInput, settings: ServerSettingsValue) =>
    `${JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.modelFilter ?? null,
    ]).slice(0, -1)},${persistedSummarySettingsJson(settings)}]`;

  const rememberPersistedSummary = (
    key: string,
    summary: UsageSummary,
    entryRatesVersion: number,
    entryFileCacheVersion: number,
  ) => {
    if (persistedSummaries.has(key)) persistedSummaries.delete(key);
    persistedSummaries.set(key, {
      summary,
      ratesVersion: entryRatesVersion,
      fileCacheVersion: entryFileCacheVersion,
    });
    if (persistedSummaries.size > PERSISTED_SUMMARY_LIMIT) {
      const oldest = persistedSummaries.keys().next().value;
      if (oldest !== undefined) persistedSummaries.delete(oldest);
    }
    summaryCacheDirty = true;
  };

  let persistedSummariesJustValidated = false;
  const ensurePersistedSummariesLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const raw = yield* fileSystem.readFileString(summaryCachePath);
      const saved = parsePersistedSummaryCache(raw);
      if (saved === null || saved.contractVersion !== USAGE_CONTRACT_VERSION) return;
      const [scanStat, ratesStat] = yield* Effect.all(
        [statFingerprint(scanCachePath), statFingerprint(ratesCachePath)],
        { concurrency: 2 },
      );
      // Drop stale disk snapshots on load so a later flush can never re-stamp them as valid.
      if (
        scanStat.size === 0 ||
        scanStat.size !== saved.scanCacheSize ||
        scanStat.mtimeMs !== saved.scanCacheMtimeMs ||
        ratesStat.size !== saved.ratesCacheSize ||
        ratesStat.mtimeMs !== saved.ratesCacheMtimeMs
      ) {
        return;
      }
      persistedSummaryMeta = {
        scanCacheSize: saved.scanCacheSize,
        scanCacheMtimeMs: saved.scanCacheMtimeMs,
        ratesCacheSize: saved.ratesCacheSize,
        ratesCacheMtimeMs: saved.ratesCacheMtimeMs,
      };
      persistedSummariesJustValidated = true;
      for (const entry of saved.entries) {
        if (!persistedSummaries.has(entry.key)) {
          persistedSummaries.set(entry.key, {
            summary: entry.summary,
            ratesVersion: -1,
            fileCacheVersion: -1,
            fromDisk: true,
          });
        }
      }
    }).pipe(Effect.ignoreCause),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      const snapshotFileCacheVersion = fileCacheVersion;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.tap(() =>
          Effect.sync(() => {
            persistedFileCacheVersion = snapshotFileCacheVersion;
          }),
        ),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
    if (
      summaryCacheDirty &&
      persistedSummaries.size > 0 &&
      !cacheDirty &&
      persistedFileCacheVersion === fileCacheVersion &&
      persistedRatesVersion === ratesVersion
    ) {
      const [scanStat, ratesStat] = yield* Effect.all([
        statFingerprint(scanCachePath),
        statFingerprint(ratesCachePath),
      ]);
      // Keep summaryCacheDirty set if the scan cache snapshot is not on disk yet or drifted from
      // in-memory state, so the next flush writes both together.
      if (
        !cacheDirty &&
        persistedFileCacheVersion === fileCacheVersion &&
        persistedRatesVersion === ratesVersion &&
        scanStat.size > 0
      ) {
        summaryCacheDirty = false;
        const matchingEntries: Array<{ readonly key: string; readonly summary: UsageSummary }> = [];
        for (const [key, entry] of persistedSummaries) {
          const matches = entry.fromDisk
            ? !ratesFileUpdatedSinceBoot && !scanCacheChangedSinceBoot
            : entry.ratesVersion === ratesVersion && entry.fileCacheVersion === fileCacheVersion;
          if (matches) {
            matchingEntries.push({ key, summary: entry.summary });
          } else {
            persistedSummaries.delete(key);
          }
        }
        if (matchingEntries.length > 0) {
          const payload = {
            version: 1 as const,
            contractVersion: USAGE_CONTRACT_VERSION,
            scanCacheSize: scanStat.size,
            scanCacheMtimeMs: scanStat.mtimeMs,
            ratesCacheSize: ratesStat.size,
            ratesCacheMtimeMs: ratesStat.mtimeMs,
            entries: matchingEntries,
          };
          yield* Effect.sync(() => encodeUsageRecordKey(payload)).pipe(
            Effect.flatMap((contents) => writeCacheFile(summaryCachePath, contents)),
            Effect.catchCause(() =>
              Effect.sync(() => {
                summaryCacheDirty = true;
              }),
            ),
          );
        }
      }
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  let persistDebounceFiber: Fiber.Fiber<void> | undefined;
  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        pendingPersists.add(fiber);
        fiber.addObserver(() => pendingPersists.delete(fiber));
        return fiber;
      }),
    );
  const schedulePersist = Effect.suspend(() => {
    if ((!cacheDirty && !summaryCacheDirty) || persistDebounceFiber !== undefined)
      return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            persistDebounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistCaches)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        persistDebounceFiber = fiber;
      }),
    );
  });
  const awaitPersisted = Effect.suspend(() => {
    const waiting = persistDebounceFiber;
    persistDebounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cacheDirty || summaryCacheDirty
            ? trackPersist(persistCaches).pipe(Effect.flatMap(Fiber.await))
            : Effect.void,
        ),
      ),
      Effect.andThen(
        Effect.forEach(
          scanReaders,
          ({ reader }) =>
            reader.awaitPersisted === undefined
              ? Effect.void
              : reader.awaitPersisted(config.stateDir).pipe(Effect.provideContext(readerContext)),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
    readonly failed?: true;
    readonly update?: {
      readonly entry: CachedFile;
      readonly replaces: CachedFile | undefined;
      readonly pureAppend?: readonly UsageRecord[];
    };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
        cached,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : [],
        failed: true,
      };

    if (cached !== undefined && cached.provider === provider) {
      const identity = (record: UsageRecord) =>
        encodeUsageRecordKey([
          record.provider,
          record.sessionId,
          record.timestampMs,
          record.model,
          record.rateModel,
          record.totals,
          record.reportedCostUsd,
          record.reportedCredits,
          record.dedupeKey,
        ]);
      if (!parsed.resumed) {
        // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
        // corrections, since the history that resolved them may no longer be available.
        // Equal requests keep their own corrections by matching occurrences in order.
        const saved = new Map<string, UsageRecord[]>();
        for (const previous of [...cached.records, ...cached.tailRecords]) {
          const corrected = correctedRecord(previous);
          const key = identity(corrected);
          const occurrences = saved.get(key);
          if (occurrences === undefined) saved.set(key, [corrected]);
          else occurrences.push(corrected);
        }
        for (const record of [...parsed.records, ...parsed.tailRecords]) {
          const corrected = saved.get(identity(record))?.shift();
          if (
            record.unresolvedServiceTierTurnId !== undefined &&
            corrected !== undefined &&
            corrected.unresolvedServiceTierTurnId === undefined
          ) {
            resolvedRecords.set(record, corrected);
            hasResolvedRecords = true;
          }
        }
      } else if (cached.tailRecords.length > 0) {
        // Completing a tentative line reparses it. Reuse its saved correction only when the
        // same usage is emitted again, without putting inferred tiers in the parser state.
        const reparsed = [...parsed.records, ...parsed.tailRecords];
        for (const [index, previous] of cached.tailRecords.entries()) {
          const record = reparsed[index];
          const corrected = correctedRecord(previous);
          if (
            record?.unresolvedServiceTierTurnId !== undefined &&
            corrected.unresolvedServiceTierTurnId === undefined &&
            identity(record) === identity(corrected)
          ) {
            resolvedRecords.set(record, corrected);
            hasResolvedRecords = true;
          }
        }
      }
    }
    const tailRecords = parsed.tailRecords;
    let records: readonly UsageRecord[];
    let pureAppend: readonly UsageRecord[] | undefined;
    if (parsed.resumed && cached !== undefined) {
      const merged = appendDedupedWithinFile(cached.records, parsed.records, (key) =>
        dedupeKeyCounts.has(key),
      );
      records = merged.records;
      if (!merged.mergedIntoBase && cached.tailRecords.length === 0 && tailRecords.length === 0) {
        pureAppend = merged.appendedUnique;
      }
    } else {
      records = dedupeWithinFile(parsed.records);
    }

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
        ...(pureAppend === undefined ? {} : { pureAppend }),
      },
    };
  });

  interface ScannedFile {
    readonly path: string;
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
  }

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files: readonly ScannedFile[] | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
    reusedListing?: {
      readonly listedAtMs: number;
      readonly allFiles: readonly TranscriptFile[];
      readonly walked: readonly string[];
    },
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists =
      reusedListing !== undefined
        ? true
        : yield* fileSystem.exists(dir).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    let files: readonly TranscriptFile[];
    let walked: readonly string[];
    let failedPaths: number;
    let listingTimestampMs: number | undefined;
    if (reusedListing !== undefined) {
      files = reusedListing.allFiles.filter((file) => file.mtimeMs >= windowStartMs);
      walked = reusedListing.walked;
      failedPaths = 0;
      listingTimestampMs = reusedListing.listedAtMs;
    } else {
      const listed = yield* Effect.promise(() =>
        listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
      );
      files = listed.files;
      walked = listed.walked;
      failedPaths = listed.failedPaths;
      if (failedPaths === 0) {
        const listedAtMs = yield* Clock.currentTimeMillis;
        lastDirListings.set(coverageKey(source), {
          listedAtMs,
          allFiles: listed.allFiles,
          walked,
        });
      }
    }
    type ReadOutcome = {
      readonly path: string;
      readonly records: readonly UsageRecord[];
      readonly malformedRecords: readonly number[];
      readonly cached?: CachedFile;
      readonly failed?: true;
      readonly update?: {
        readonly entry: CachedFile;
        readonly replaces: CachedFile | undefined;
        readonly pureAppend?: readonly UsageRecord[];
      };
    };
    const read: Array<ReadOutcome | undefined> = Array.from({ length: files.length });
    const misses: Array<{ readonly index: number; readonly file: TranscriptFile }> = [];
    // Resolve unchanged cache hits synchronously without allocating Effect fibers per file.
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      const cached = fileCache.get(file.path);
      if (
        cached !== undefined &&
        cached.size === file.size &&
        cached.mtimeMs === file.mtimeMs &&
        cached.provider === provider
      ) {
        read[i] = {
          path: file.path,
          records:
            cached.tailRecords.length === 0
              ? cached.records
              : [...cached.records, ...cached.tailRecords],
          malformedRecords: cached.malformedRecords,
          cached,
        };
      } else {
        misses.push({ index: i, file });
      }
    }
    if (misses.length > 0) {
      const readMisses = yield* Effect.forEach(
        misses,
        ({ index, file }) =>
          readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
            Effect.map((result) => ({ index, outcome: { path: file.path, ...result } })),
          ),
        { concurrency: TRANSCRIPT_READ_CONCURRENCY },
      );
      for (let i = 0; i < readMisses.length; i += 1) {
        const { index, outcome } = readMisses[i]!;
        read[index] = outcome;
      }
    }
    let parsedCount = 0;
    let failedReads = 0;
    const parsedFiles: ScannedFile[] = [];
    for (let i = 0; i < read.length; i += 1) {
      const item = read[i]!;
      if (item.failed) failedReads += 1;
      const { path, records, malformedRecords, cached, update } = item;
      if (update === undefined) {
        parsedFiles.push(
          cached === undefined
            ? { path, records, malformedRecords }
            : { path, records, malformedRecords, cached },
        );
        continue;
      }
      parsedCount += 1;
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        const correctedRecords = correctedBatch(update.entry.records);
        const correctedTail = correctedBatch(update.entry.tailRecords);
        const stored: CachedFile = {
          ...update.entry,
          records: correctedRecords,
          tailRecords: correctedTail,
        };
        const pureAppend =
          update.pureAppend !== undefined &&
          current === update.replaces &&
          correctedRecords === update.entry.records &&
          correctedTail === update.entry.tailRecords
            ? update.pureAppend
            : undefined;
        setFileCache(path, stored, pureAppend);
        cacheDirty = true;
        parsedFiles.push({ path, records, malformedRecords, cached: stored });
      } else {
        parsedFiles.push({ path, records, malformedRecords });
      }
    }
    let livePaths: Set<string> | undefined;
    for (let i = 0; i < read.length; i += 1) {
      const file = read[i]!;
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      if (livePaths === undefined) livePaths = new Set(files.map((item) => item.path));
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && deleteFileCache(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + failedReads;
    if (unread === 0) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, listingTimestampMs ?? (yield* Clock.currentTimeMillis));
    }
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": parsedCount,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    transcriptsFromMemory: boolean,
    scansFromMemory: boolean,
    startedAtMs: number,
    maxStaleMs: number | undefined,
  ) {
    let oldestReusedScanAtMs = startedAtMs;
    const scanReadersCouldReuse =
      !scansFromMemory &&
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      lastScanReaderFreshAtMs > 0 &&
      startedAtMs - lastScanReaderFreshAtMs <= maxStaleMs;
    if (scanReadersCouldReuse && lastScanReaderFreshAtMs < oldestReusedScanAtMs) {
      oldestReusedScanAtMs = lastScanReaderFreshAtMs;
    }

    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({
              instances,
              settings,
              windowStartMs,
              retentionCutoffMs,
              awaitRefresh,
              fromMemory: scansFromMemory,
              ...(scanReadersCouldReuse && maxStaleMs !== undefined ? { maxStaleMs } : {}),
              stateDir: config.stateDir,
            }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent transcript directories concurrently with bounded concurrency; Effect.forEach preserves order.
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        Effect.forEach(
          dirs,
          (dir) => {
            const canReuse =
              !transcriptsFromMemory &&
              maxStaleMs !== undefined &&
              maxStaleMs > 0 &&
              !dirs.some(
                (other) =>
                  other.provider !== dir.provider &&
                  (isWithinDirectory(other.dir, dir.dir) || isWithinDirectory(dir.dir, other.dir)),
              );
            const freshAt = canReuse
              ? freshFullScanAtMs(dir, windowStartMs, startedAtMs, maxStaleMs)
              : undefined;
            if (freshAt !== undefined && freshAt < oldestReusedScanAtMs) {
              oldestReusedScanAtMs = freshAt;
            }
            const listing =
              freshAt === undefined && canReuse ? lastDirListings.get(coverageKey(dir)) : undefined;
            const reusedListing =
              listing !== undefined &&
              maxStaleMs !== undefined &&
              startedAtMs - listing.listedAtMs <= maxStaleMs
                ? listing
                : undefined;
            if (reusedListing !== undefined && reusedListing.listedAtMs < oldestReusedScanAtMs) {
              oldestReusedScanAtMs = reusedListing.listedAtMs;
            }
            return scanTranscriptDir(
              dir,
              windowStartMs,
              transcriptsFromMemory || freshAt !== undefined,
              reusedListing,
            );
          },
          { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
        ),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const flattenedScanDirs = scanDirs.flat();
    if (
      !scansFromMemory &&
      !scanReadersCouldReuse &&
      !flattenedScanDirs.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      )
    ) {
      lastScanReaderFreshAtMs = Math.max(lastScanReaderFreshAtMs, startedAtMs);
    }
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...flattenedScanDirs];
    return {
      scanned,
      effectiveScannedAtMs: oldestReusedScanAtMs,
    };
  });

  const summaryCache = new Map<
    string,
    { readonly summary: UsageSummary; readonly scannedAtMs: number }
  >();

  const summaryCacheKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    ratesVer: number,
    cacheVer: number,
  ) =>
    `${JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      input.modelFilter ?? null,
      ratesVer,
      cacheVer,
    ]).slice(0, -1)},${usageSettingsKey(settings)}]`;

  const rememberSummary = (key: string, summary: UsageSummary, scannedAtMs: number) => {
    if (summaryCache.has(key)) summaryCache.delete(key);
    summaryCache.set(key, { summary, scannedAtMs });
    if (summaryCache.size > SUMMARY_CACHE_CAPACITY) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
  };

  const markCountedSourcesRefreshing = (saved: UsageSummary) => {
    const countedSources = new Set<string>();
    for (let i = 0; i < saved.buckets.length; i += 1) {
      const bucket = saved.buckets[i]!;
      countedSources.add(`${bucket.provider}\0${bucket.sourcePath ?? ""}`);
    }
    let markedRefreshing = false;
    const sources = saved.sources.map((source) => {
      const hasBuckets =
        countedSources.has(
          `${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`,
        ) || countedSources.has(`${source.fingerprint.provider}\0`);
      if (hasBuckets) {
        markedRefreshing = true;
        return { ...source, refreshing: true as const };
      }
      return source;
    });
    return { sources, markedRefreshing };
  };

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }

    // On a restarted server before the large scan cache is parsed, answer a provisional daily
    // read straight from the persisted summary snapshot (validated against scan/rates cache stat)
    // and warm the raw caches in the background for the follow-up exact scan.
    if (provisional && input.resolution !== "hour" && !scanCacheLoaded) {
      yield* ensurePersistedSummariesLoaded;
      const saved = persistedSummaries.get(persistedSummaryKey(input, settings))?.summary;
      if (saved !== undefined && persistedSummaryMeta !== null) {
        let validSnapshot = false;
        if (persistedSummariesJustValidated) {
          persistedSummariesJustValidated = false;
          validSnapshot = true;
        } else {
          const [scanStat, ratesStat] = yield* Effect.all(
            [statFingerprint(scanCachePath), statFingerprint(ratesCachePath)],
            { concurrency: 2 },
          );
          validSnapshot =
            scanStat.size > 0 &&
            scanStat.size === persistedSummaryMeta.scanCacheSize &&
            scanStat.mtimeMs === persistedSummaryMeta.scanCacheMtimeMs &&
            ratesStat.size === persistedSummaryMeta.ratesCacheSize &&
            ratesStat.mtimeMs === persistedSummaryMeta.ratesCacheMtimeMs;
        }
        if (validSnapshot) {
          const { sources: markedSources, markedRefreshing } = markCountedSourcesRefreshing(saved);
          if (markedRefreshing) {
            const liveAccessRequests = yield* accessRequests(settings).pipe(
              Effect.provideContext(readerContext),
            );
            yield* Effect.all([ensureScanCacheLoaded, loadSavedRates], { concurrency: 2 }).pipe(
              Effect.forkIn(serviceScope),
            );
            const finishedAtMs = yield* Clock.currentTimeMillis;
            // readAt stays the scan time: clients let the newest read win when two servers share a directory.
            return {
              summary: {
                ...saved,
                sources: markedSources,
                accessRequests: liveAccessRequests,
                scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
                revision: saved.revision ?? computeUsageSummaryRevision(input, saved.buckets),
              },
              fromMemory: true,
            };
          }
        }
      }
    }

    const maxStaleMs = provisional ? undefined : input.maxStaleMs;
    if (provisional || (maxStaleMs !== undefined && maxStaleMs > 0)) {
      yield* Effect.all([ensureScanCacheLoaded, loadSavedRates], { concurrency: 2 });
    } else {
      yield* ensureScanCacheLoaded;
    }
    if (provisional) {
      const cachedSummary = summaryCache.get(
        summaryCacheKey(input, settings, ratesVersion, fileCacheVersion),
      );
      if (cachedSummary !== undefined) {
        const { sources: markedSources, markedRefreshing } = markCountedSourcesRefreshing(
          cachedSummary.summary,
        );
        if (markedRefreshing) {
          const liveAccessRequests = yield* accessRequests(settings).pipe(
            Effect.provideContext(readerContext),
          );
          return {
            summary: {
              ...cachedSummary.summary,
              sources: markedSources,
              accessRequests: liveAccessRequests,
              scanDurationMs: 0,
            },
            fromMemory: true,
          };
        }
      }
    } else if (maxStaleMs !== undefined && maxStaleMs > 0) {
      const cachedSummary = summaryCache.get(
        summaryCacheKey(input, settings, ratesVersion, fileCacheVersion),
      );
      if (cachedSummary !== undefined && startedAtMs - cachedSummary.scannedAtMs <= maxStaleMs) {
        const liveAccessRequests = yield* accessRequests(settings).pipe(
          Effect.provideContext(readerContext),
        );
        return {
          summary: {
            ...cachedSummary.summary,
            accessRequests: liveAccessRequests,
            scanDurationMs: 0,
          },
          fromMemory: false,
        };
      }
    }

    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    const strictTzMarginMs = 15 * 60 * 60 * 1000;
    const strictWindowMinMs =
      hourlyWindow?.sinceTimeMs ?? Date.parse(`${input.sinceDay}T00:00:00Z`) + strictTzMarginMs;
    const strictWindowMaxMs =
      hourlyWindow !== null
        ? hourlyWindow.untilTimeMs - 1
        : Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 - strictTzMarginMs;

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const [, collected] = yield* Effect.all(
        [
          fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
            provisional,
            startedAtMs,
            maxStaleMs,
          ),
        ],
        { concurrency: 2 },
      );
      return {
        scannedDirs: collected.scanned,
        effectiveScannedAtMs: collected.effectiveScannedAtMs,
        fromMemory,
      };
    });
    const isDaily = input.resolution !== "hour";
    const [{ scannedDirs, effectiveScannedAtMs, fromMemory }, , pendingAccessRequests] =
      yield* Effect.all(
        [
          collect,
          provisional ? Effect.void : ensureRates(false),
          accessRequests(settings).pipe(Effect.provideContext(readerContext)),
        ],
        { concurrency: "unbounded" },
      );

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };

    interface DirFileEntry extends ScannedFile {
      readonly preFiltered: boolean;
    }

    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const providerFiles = filesByProvider.get(provider);
      if (providerFiles === undefined || providerFiles.size < 2) continue;
      const within = withinDir(dir);
      const currentOrder: string[] = [];
      const memberSet = new Set<string>();
      for (const filePath of providerFiles.keys()) {
        if (within(filePath)) {
          currentOrder.push(filePath);
          memberSet.add(filePath);
        }
      }
      if (currentOrder.length < 2) continue;
      const listed = new Set<string>();
      const target: string[] = [];
      for (let i = 0; i < walked.length; i += 1) {
        const filePath = walked[i]!;
        listed.add(filePath);
        if (memberSet.has(filePath)) target.push(filePath);
      }
      for (let i = 0; i < currentOrder.length; i += 1) {
        const filePath = currentOrder[i]!;
        if (!listed.has(filePath)) target.push(filePath);
      }
      let inOrder = target.length === currentOrder.length;
      if (inOrder) {
        for (let i = 0; i < currentOrder.length; i += 1) {
          if (currentOrder[i] !== target[i]) {
            inOrder = false;
            break;
          }
        }
      }
      if (inOrder) continue;
      const saved = [...fileCache.keys()];
      let next = 0;
      const ordered = saved.map((filePath) =>
        memberSet.has(filePath) ? target[next++]! : filePath,
      );
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      const providerEntries = new Map(providerFiles);
      providerFiles.clear();
      let providerNext = 0;
      for (const filePath of providerEntries.keys()) {
        const resolved = memberSet.has(filePath) ? target[providerNext++]! : filePath;
        providerFiles.set(resolved, providerEntries.get(resolved)!);
      }
      fileCacheVersion += 1;
      if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
      cacheDirty = true;
    }

    const filesByDir: DirFileEntry[][] = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles: ScannedFile[] = [...(files ?? [])];
      if (transcriptFormats.has(provider)) {
        const providerFiles = filesByProvider.get(provider);
        if (providerFiles !== undefined && providerFiles.size > 0) {
          const livePaths =
            retainedFiles.length === 0
              ? undefined
              : new Set(retainedFiles.map((file) => file.path));
          const isRetained = withinDir(dir);
          for (const [filePath, entry] of providerFiles) {
            if (
              entry.mtimeMs < retainedSinceMs ||
              (livePaths !== undefined && livePaths.has(filePath)) ||
              !isRetained(filePath)
            )
              continue;
            retainedFiles.push({
              path: filePath,
              records:
                entry.tailRecords.length === 0
                  ? entry.records
                  : [...entry.records, ...entry.tailRecords],
              malformedRecords: entry.malformedRecords,
              cached: entry,
            });
          }
        }
      }
      const kept: DirFileEntry[] = [];
      for (let i = 0; i < retainedFiles.length; i += 1) {
        const file = retainedFiles[i]!;
        if (file.cached !== undefined) {
          const meta = getFileMeta(file.cached);
          const outOfRange =
            hourlyWindow !== null
              ? meta.maxTimestampMs < hourlyWindow.sinceTimeMs ||
                meta.minTimestampMs >= hourlyWindow.untilTimeMs
              : meta.maxTimestampMs < windowStartMs || meta.minTimestampMs > windowEndMs;
          if (!meta.hasDedupeKey && outOfRange) {
            const malformed =
              file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
            if (malformed.length > 0) {
              kept.push({
                path: file.path,
                records: [],
                malformedRecords: malformed,
                preFiltered: true,
              });
            }
            continue;
          }
          if (isIsolatedCachedFile(file.cached)) {
            kept.push({ ...file, preFiltered: false });
            continue;
          }
        }
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords =
          file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
        if (records.length > 0 || malformedRecords.length > 0) {
          kept.push({ ...file, records, malformedRecords, preFiltered: true });
        }
      }
      return kept;
    });

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    const rateModels = new Set<string>();
    const addRateModel = (rawModel: string, rateModel: string | undefined) => {
      const alias = modelAliases.get(rawModel);
      const model = alias ?? rawModel;
      if (priceOverrides.has(model.trim())) return;
      rateModels.add(alias === undefined ? (rateModel ?? model) : model);
    };
    for (let d = 0; d < filesByDir.length; d += 1) {
      const files = filesByDir[d]!;
      for (let f = 0; f < files.length; f += 1) {
        const file = files[f]!;
        if (file.cached !== undefined && !getFileMeta(file.cached).hasUnresolvedTier) {
          const meta = getFileMeta(file.cached);
          if (
            meta.allHaveDedupeKey ||
            (!file.preFiltered &&
              meta.minTimestampMs >= strictWindowMinMs &&
              meta.maxTimestampMs <= strictWindowMaxMs)
          ) {
            for (let m = 0; m < meta.models.length; m += 1) {
              const item = meta.models[m]!;
              addRateModel(item.model, item.rateModel);
            }
            continue;
          }
          if (!file.preFiltered) {
            let prevModel = "";
            let prevRateModel: string | undefined;
            for (let r = 0; r < file.records.length; r += 1) {
              const record = file.records[r]!;
              if (record.dedupeKey !== null || inWindow(record.timestampMs)) {
                if (record.model !== prevModel || record.rateModel !== prevRateModel) {
                  prevModel = record.model;
                  prevRateModel = record.rateModel;
                  addRateModel(record.model, record.rateModel);
                }
              }
            }
            continue;
          }
        }
        let prevModel = "";
        let prevRateModel: string | undefined;
        for (let r = 0; r < file.records.length; r += 1) {
          const record = file.records[r]!;
          if (record.model !== prevModel || record.rateModel !== prevRateModel) {
            prevModel = record.model;
            prevRateModel = record.rateModel;
            addRateModel(record.model, record.rateModel);
          }
        }
      }
    }
    // Capture fileCacheVersion before refreshForUnlistedModels or resolveServiceTiers can yield
    // to concurrent scans that replace collected file snapshots.
    let scanFileCacheVersion = fileCacheVersion;
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    // Snapshot rates and pricing metadata together before resolveServiceTiers can yield to a concurrent refresh.
    const scanRates = rates;
    const scanRatesVersion = ratesVersion;
    const scanRatesDataVersion = ratesDataVersion;
    const summaryPricing = pricing();
    const rateModelResolver = (provider: UsageProviderKind, model: string) =>
      providerRateModels.get(provider)?.(model);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: scanRates,
      priceOverrides,
      modelAliases,
      rateModel: rateModelResolver,
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          if (file.cached !== undefined && !getFileMeta(file.cached).hasUnresolvedTier) continue;
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        hasResolvedRecords = true;
        resolvedAny = true;
      }
    }
    const replacedCachedEntries = new Map<CachedFile, CachedFile>();
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        const updated: CachedFile = { ...entry, records, tailRecords };
        setFileCache(filePath, updated);
        scanFileCacheVersion += 1;
        replacedCachedEntries.set(entry, updated);
        cacheDirty = true;
      }
    }

    const allFiles: DirFileEntry[] = [];
    const activeCachedFiles = new Map<DirFileEntry, CachedFile>();
    const seenCachedFiles = new Set<CachedFile>();
    const duplicateCachedFiles = new Set<CachedFile>();
    const externalCollisions = new Set<string>();
    let staleFileSnapshot = false;
    for (const [dirIndex, files] of filesByDir.entries()) {
      const dirProvider = scannedDirs[dirIndex]!.provider;
      const isTranscriptProvider = transcriptFormats.has(dirProvider);
      for (const file of files) {
        allFiles.push(file);
        const resolvedCached =
          file.cached === undefined
            ? undefined
            : (replacedCachedEntries.get(file.cached) ?? file.cached);
        const currentCached = fileCache.get(file.path);
        // If a concurrent scan replaced or removed this file in fileCache while yields ran,
        // treat this snapshot as uncached so dedupe keys collide safely and skip summary caching.
        const activeCached =
          resolvedCached !== undefined && currentCached === resolvedCached
            ? resolvedCached
            : undefined;
        if (activeCached !== undefined) {
          activeCachedFiles.set(file, activeCached);
          if (seenCachedFiles.has(activeCached)) duplicateCachedFiles.add(activeCached);
          else seenCachedFiles.add(activeCached);
        } else {
          const overwrittenBySameProvider =
            currentCached === undefined || currentCached.provider === dirProvider;
          if (
            (resolvedCached !== undefined && overwrittenBySameProvider) ||
            (isTranscriptProvider && file.records.length > 0 && overwrittenBySameProvider)
          ) {
            staleFileSnapshot = true;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null && dedupeKeyCounts.has(record.dedupeKey)) {
              externalCollisions.add(record.dedupeKey);
            }
          }
        }
      }
    }
    const crossFileSessions = sharedSessions(allFiles);

    const rollupBasePrefix = isDaily ? `${input.timeZone}\0${scanRatesDataVersion}` : "";
    const defaultRollupContextKey = isDaily ? `${rollupBasePrefix}\0\0\0` : "";
    const fullOverridesKey =
      isDaily && priceOverrides.size > 0 ? encodeUsageRecordKey(settings.usagePriceOverrides) : "";
    const fullAliasesKey =
      isDaily && modelAliases.size > 0 ? encodeUsageRecordKey(settings.usageModelAliases) : "";
    const fullFilterKey =
      isDaily && input.modelFilter !== undefined ? encodeUsageRecordKey(input.modelFilter) : "";
    const hasCustomPricingOrAliases = modelAliases.size > 0 || priceOverrides.size > 0;
    const fileRollupContextKey = (meta: FileMeta, filterMode: "all" | "partial"): string => {
      if (!hasCustomPricingOrAliases && filterMode === "all") return defaultRollupContextKey;
      let hasRelevantAlias = false;
      let hasRelevantOverride = false;
      if (hasCustomPricingOrAliases) {
        for (let i = 0; i < meta.models.length; i += 1) {
          const rawModel = meta.models[i]!.model;
          const alias = modelAliases.get(rawModel);
          if (alias !== undefined) hasRelevantAlias = true;
          const effectiveModel = (alias ?? rawModel).trim();
          if (priceOverrides.has(effectiveModel)) hasRelevantOverride = true;
        }
      }
      const oKey = hasRelevantOverride ? fullOverridesKey : "";
      const aKey = hasRelevantAlias ? fullAliasesKey : "";
      const fKey = filterMode === "partial" ? fullFilterKey : "";
      return `${rollupBasePrefix}\0${oKey}\0${aKey}\0${fKey}`;
    };
    const rollupDayFormatter = isDaily ? makeUsageDayFormatter(input.timeZone) : undefined;
    const getOrBuildRollup = (
      entry: CachedFile,
      meta: FileMeta,
      filterMode: "all" | "partial",
    ): PreAggregatedFileRollup => {
      const contextKey = fileRollupContextKey(meta, filterMode);
      let byContext = fileRollupCache.get(entry);
      const existing = byContext?.get(contextKey);
      if (existing !== undefined) return existing;
      const rollupOptions = {
        timeZone: input.timeZone,
        rates: scanRates,
        priceOverrides,
        modelAliases,
        rateModel: rateModelResolver,
        ...(filterMode === "partial" && input.modelFilter !== undefined
          ? { modelFilter: input.modelFilter }
          : {}),
      };
      // If this entry is a pure append onto a cached file that already has a rollup for this context,
      // pre-aggregate only the newly appended records and merge into the base rollup.
      const appendInfo = rollupAppendSource.get(entry);
      const baseRollup = appendInfo?.baseRollups.get(contextKey);
      const rollup =
        baseRollup !== undefined && appendInfo !== undefined
          ? mergePreAggregatedRollups(
              baseRollup,
              preAggregateFileRecords(appendInfo.appended, rollupOptions, rollupDayFormatter),
            )
          : preAggregateFileRecords(entry.records, rollupOptions, rollupDayFormatter);
      if (appendInfo !== undefined) {
        appendInfo.baseRollups.delete(contextKey);
        if (appendInfo.baseRollups.size === 0) rollupAppendSource.delete(entry);
      }
      if (byContext === undefined) {
        byContext = new Map();
        fileRollupCache.set(entry, byContext);
      } else if (byContext.size >= FILE_ROLLUP_CONTEXT_LIMIT) {
        const oldestKey = byContext.keys().next().value;
        if (oldestKey !== undefined) byContext.delete(oldestKey);
      }
      byContext.set(contextKey, rollup);
      return rollup;
    };

    let hasTransientSourceIssue = false;
    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;

      for (const file of filesByDir[index] ?? []) {
        const cached = activeCachedFiles.get(file);
        const isolatedCached =
          cached !== undefined &&
          isIsolatedCachedFile(cached) &&
          !duplicateCachedFiles.has(cached) &&
          (externalCollisions.size === 0 ||
            !getFileMeta(cached).uniqueDedupeKeys.some((key) => externalCollisions.has(key))) &&
          !(
            sharedSessionProviders.has(provider) &&
            getFileMeta(cached).sessionIds.some((id) => crossFileSessions.has(id))
          );

        if (isDaily && isolatedCached) {
          const meta = getFileMeta(cached);
          const malformedInWindow = file.preFiltered
            ? file.malformedRecords.length
            : file.malformedRecords.length === 0
              ? 0
              : file.malformedRecords.filter(inWindow).length;
          // Out-of-window isolated files cannot contribute any bucket; preserve scannedFiles parity without building a rollup.
          if (meta.maxTimestampMs < windowStartMs || meta.minTimestampMs > windowEndMs) {
            if (!meta.hasDedupeKey && malformedInWindow === 0) continue;
            malformedRecords += malformedInWindow;
            if (!meta.hasDedupeKey) {
              skippedFiles += 1;
            } else {
              scannedFiles += 1;
            }
            continue;
          }
          const filterMode = classifyFileModelFilter(input.modelFilter, provider, meta.models);
          if (filterMode === "none") {
            const hasRelevant =
              meta.hasDedupeKey ||
              (meta.minTimestampMs >= strictWindowMinMs &&
                meta.maxTimestampMs <= strictWindowMaxMs) ||
              cached.records.some((record) => inWindow(record.timestampMs));
            if (!hasRelevant && malformedInWindow === 0) continue;
            malformedRecords += malformedInWindow;
            if (!hasRelevant) skippedFiles += 1;
            else scannedFiles += 1;
            continue;
          }
          const rollup = getOrBuildRollup(cached, meta, filterMode);
          const hasRelevant =
            meta.hasDedupeKey ||
            rollup.rawDays.some((day) => day >= input.sinceDay && day <= input.untilDay);
          if (!hasRelevant && malformedInWindow === 0) continue;
          malformedRecords += malformedInWindow;
          if (!hasRelevant) {
            skippedFiles += 1;
            continue;
          }
          scannedFiles += 1;
          for (const bucket of rollup.buckets) {
            if (aggregator.addPreAggregated(bucket, dir)) {
              counted = true;
              for (const sessionId of bucket.sessionIds) sessionIds.add(sessionId);
            }
          }
          continue;
        }

        if (hourlyWindow !== null && isolatedCached) {
          const meta = getFileMeta(cached);
          const malformedInWindow = file.preFiltered
            ? file.malformedRecords.length
            : file.malformedRecords.length === 0
              ? 0
              : file.malformedRecords.filter(inWindow).length;
          if (
            meta.maxTimestampMs < hourlyWindow.sinceTimeMs ||
            meta.minTimestampMs >= hourlyWindow.untilTimeMs
          ) {
            if (!meta.hasDedupeKey && malformedInWindow === 0) continue;
            malformedRecords += malformedInWindow;
            if (!meta.hasDedupeKey) skippedFiles += 1;
            else scannedFiles += 1;
            continue;
          }
          let matchedAnyRecord = false;
          for (let r = 0; r < cached.records.length; r += 1) {
            const record = cached.records[r]!;
            if (
              record.timestampMs < hourlyWindow.sinceTimeMs ||
              record.timestampMs >= hourlyWindow.untilTimeMs
            ) {
              continue;
            }
            matchedAnyRecord = true;
            if (aggregator.add(record, dir)) {
              counted = true;
              if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
            }
          }
          const hasRelevant = meta.hasDedupeKey || matchedAnyRecord;
          if (!hasRelevant && malformedInWindow === 0) continue;
          malformedRecords += malformedInWindow;
          if (!hasRelevant) skippedFiles += 1;
          else scannedFiles += 1;
          continue;
        }

        const records = file.preFiltered
          ? file.records
          : file.records.filter(
              (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
            );
        const fileMalformed = file.preFiltered
          ? file.malformedRecords
          : file.malformedRecords.length === 0
            ? []
            : file.malformedRecords.filter(inWindow);
        if (records.length === 0 && fileMalformed.length === 0) continue;

        malformedRecords += fileMalformed.length;
        if (records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          if (aggregator.add(usageRecord, dir)) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
        }
      }

      const sourceRefreshing =
        refreshing || (fromMemory && counted && transcriptFormats.has(provider));
      // Deterministic malformed JSON lines inside cached files are stable across reads;
      // only unread paths, failed reads, or still-refreshing sources block summary caching.
      if (sourceRefreshing || status === "partial" || status === "failed") {
        hasTransientSourceIssue = true;
      }

      const sourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(sourceRefreshing ? { refreshing: true } : {}),
      });
    }

    if (retentionCutoffMs > 0) {
      yield* settingsService
        .withSettingsSnapshot((currentSettings) =>
          Effect.sync(() => {
            if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
              let pruned = 0;
              for (const [filePath, entry] of fileCache) {
                if (entry.mtimeMs < retentionCutoffMs && deleteFileCache(filePath)) {
                  pruned += 1;
                  scanFileCacheVersion += 1;
                }
              }
              if (pruned > 0) {
                cacheDirty = true;
                // Pruned files are no longer saved, so nothing before the cutoff stays covered.
                for (const [key, since] of coveredSince) {
                  if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
                }
                for (const [key, entries] of lastFullScans) {
                  lastFullScans.set(
                    key,
                    entries.map((entry) =>
                      entry.windowStartMs < retentionCutoffMs
                        ? { ...entry, windowStartMs: retentionCutoffMs }
                        : entry,
                    ),
                  );
                }
              }
            }
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
          ),
        );
    }

    const aggregated = aggregator.finish();
    // Reused scans keep their scan time: clients let the newest read win when two servers share a directory.
    const readAt =
      effectiveScannedAtMs < startedAtMs
        ? DateTime.makeUnsafe(effectiveScannedAtMs)
        : yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const revision = computeUsageSummaryRevision(input, aggregated.buckets);

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: pendingAccessRequests,
      revision,
    } satisfies UsageSummary;

    const isSettledSummary =
      !fromMemory &&
      !staleFileSnapshot &&
      scanFileCacheVersion === fileCacheVersion &&
      !hasTransientSourceIssue;
    if (isSettledSummary) {
      rememberSummary(
        summaryCacheKey(input, settings, scanRatesVersion, scanFileCacheVersion),
        summary,
        effectiveScannedAtMs,
      );
      if (isDaily) {
        rememberPersistedSummary(
          persistedSummaryKey(input, settings),
          summary,
          scanRatesVersion,
          scanFileCacheVersion,
        );
      }
    }

    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    `${JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
      !provisional ? (input.maxStaleMs ?? 0) : 0,
    ]).slice(0, -1)},${usageSettingsKey(settings)}]`;

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ifRevision, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    const summary = yield* Deferred.await(deferred);
    if (
      ifRevision !== undefined &&
      summary.revision !== undefined &&
      ifRevision === summary.revision
    ) {
      return { ...summary, buckets: [], notModified: true } satisfies UsageSummary;
    }
    return summary;
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

const encodeRevisionPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function computeUsageSummaryRevision(input: UsageSummaryInput, buckets: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(
      encodeRevisionPayload([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        input.modelFilter ?? null,
        buckets,
      ]),
    )
    .digest("base64url");
}

export const layer = Layer.effect(UsageService, make);
