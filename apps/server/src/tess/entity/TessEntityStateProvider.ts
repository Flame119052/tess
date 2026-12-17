// oxlint-disable effecttsgo/node-builtin-import -- migration artifacts are byte-for-byte files, so their checksums use Node crypto.
import {
  isSecretReference,
  resolveProviderInstanceSyncToLinkedMachines,
  TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES,
  TESS_ENTITY_PERSONALITY_ARTIFACTS,
  TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
  type TessEntityArtifact,
  type TessEntityPartialReply,
  type TessEntityPortableState,
  type TessEntityWorkReference,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { followHostProviders } from "../../provider/providerFollow.ts";
import {
  isProviderSecretSlot,
  providerSecretSlotInstanceId,
} from "../../provider/providerCredentialSync.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  SECRET_REDACTED,
  tessRuntimeSecretName,
} from "../../settingsSecrets.ts";
import * as TessKernelService from "../TessKernelService.ts";
import { tessHomeRootFor } from "../TessMachineSetupService.ts";
import { captureTessDatabaseSnapshot, restoreTessDatabaseSnapshot } from "@t3tools/tess-kernel";
import * as TessLiveAwarenessService from "../TessLiveAwarenessService.ts";
import * as TessProactiveService from "../TessProactiveService.ts";
import * as TessRuntimeService from "../TessRuntimeService.ts";
import { TessEntityStateProvider, TessEntityStateProviderError } from "./TessEntityService.ts";

const providerError = (
  operation: "capture" | "restore" | "quiesce" | "activate" | "deactivate",
  cause: unknown,
) =>
  new TessEntityStateProviderError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });
const isTessStateProviderError = Schema.is(TessEntityStateProviderError);
const isStateProviderError = (cause: unknown): cause is TessEntityStateProviderError =>
  isTessStateProviderError(cause);

const isSecretMarker = (value: unknown): boolean =>
  value === SECRET_REDACTED ||
  (value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    Object.values(value).every((entry) => entry === SECRET_REDACTED));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Complete an existing account whose portable copy has a stored-secret field it lacks. */
function missingProviderSecretMarkers(
  current: ServerSettingsValue,
  portable: Readonly<Record<string, ProviderInstanceConfig>>,
): ReadonlyArray<{
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}> {
  const updates: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
  }> = [];
  for (const [rawId, portableInstance] of Object.entries(portable)) {
    const instanceId = rawId as ProviderInstanceId;
    const local = current.providerInstances[instanceId];
    if (
      local === undefined ||
      local.driver !== portableInstance.driver ||
      !resolveProviderInstanceSyncToLinkedMachines(local) ||
      (local.config !== undefined && !isRecord(local.config)) ||
      !isRecord(portableInstance.config)
    ) {
      continue;
    }
    const localConfig = local.config ?? {};
    const missing = Object.entries(portableInstance.config).filter(
      ([field, value]) =>
        isSecretMarker(value) && (localConfig[field] === undefined || localConfig[field] === ""),
    );
    if (missing.length === 0) continue;
    updates.push({
      instanceId,
      instance: {
        ...local,
        config: { ...localConfig, ...Object.fromEntries(missing) },
      } as ProviderInstanceConfig,
    });
  }
  return updates;
}
const isoNow = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

const safeArtifactPath = (value: string) =>
  value.length > 0 &&
  !value.startsWith("/") &&
  !value.includes(String.fromCharCode(92)) &&
  !value.includes("\0") &&
  value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");

const HOME_ARTIFACT_PREFIX = "home/";
const HOME_FILE_LIMIT_BYTES = 8 * 1024 * 1024;
const TRACES_ARTIFACT = "traces.jsonl";
// traces.jsonl grows with every Tess action and is never trimmed, so only its recent end travels.
export const TRACES_CAPTURE_LIMIT_BYTES = 1024 * 1024;

const localOnlyHomeEntry = (name: string) =>
  name === "scratch" ||
  name === ".tess-merge-conflicts" ||
  name === "node_modules" ||
  name === ".cache" ||
  name === ".DS_Store" ||
  name.startsWith(".tess-restore-") ||
  name === ".env" ||
  name.startsWith(".env.") ||
  name.endsWith(".secret");

const signatureOf = (parts: ReadonlyArray<unknown>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const skipMissingArtifact = <A>(effect: Effect.Effect<A, PlatformError>) =>
  effect.pipe(
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.undefined
        : Effect.fail(providerError("capture", cause)),
    ),
  );

const listManagedFiles = (root: string, totalLimitBytes = Infinity) => {
  const files: string[] = [];
  let total = 0;
  const visit = (directory: string, prefix: string) => {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(directory, { withFileTypes: true });
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
      throw cause;
    }
    for (const entry of entries) {
      if (localOnlyHomeEntry(entry.name)) continue;
      const absolute = NodePath.join(directory, entry.name);
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(absolute, relative);
      } else if (entry.isFile()) {
        const stats = NodeFS.lstatSync(absolute, { throwIfNoEntry: false });
        if (!stats?.isFile() || stats.size > HOME_FILE_LIMIT_BYTES) continue;
        total += stats.size;
        if (total > totalLimitBytes) {
          throw new Error("Tess home is larger than the 24 MiB migration snapshot limit.");
        }
        files.push(relative);
      }
    }
  };
  visit(root, "");
  return files.sort();
};

const assertManagedDestination = (
  root: string,
  relative: string,
  managedFiles: ReadonlySet<string>,
) => {
  const segments = relative.split("/");
  if (segments.some(localOnlyHomeEntry)) {
    throw new Error(`Refusing to restore a local-only artifact: ${relative}.`);
  }
  let destination = root;
  for (const [index, segment] of segments.entries()) {
    destination = NodePath.join(destination, segment);
    const stats = NodeFS.lstatSync(destination, { throwIfNoEntry: false });
    if (stats === undefined) return;
    if (index < segments.length - 1 && stats.isDirectory()) continue;
    if (stats.isFile() && managedFiles.has(segments.slice(0, index + 1).join("/"))) return;
    throw new Error(`Restoring ${relative} would replace local content.`);
  }
};

export const prepareRestoredTessHome = (homeRoot: string, incoming: ReadonlySet<string>): void => {
  const home = NodeFS.lstatSync(homeRoot, { throwIfNoEntry: false });
  if (home !== undefined && !home.isDirectory()) {
    throw new Error("Tess home is not a directory.");
  }
  const scratch = NodePath.join(homeRoot, "scratch");
  const scratchInfo = NodeFS.lstatSync(scratch, { throwIfNoEntry: false });
  if (scratchInfo !== undefined && !scratchInfo.isDirectory()) {
    throw new Error("Tess home scratch is not a directory.");
  }
  const managed = new Set(listManagedFiles(homeRoot));
  for (const relative of incoming) {
    if (relative === "scratch") throw new Error("Tess home scratch must be a directory.");
    assertManagedDestination(homeRoot, relative, managed);
  }
  const backup = `${homeRoot}.pre-migration`;
  if (home !== undefined) {
    const staged = NodeFS.mkdtempSync(`${backup}.tmp-`);
    try {
      let backedUpBytes = 0;
      for (const relative of managed) {
        const source = NodePath.join(homeRoot, relative);
        const size = NodeFS.lstatSync(source).size;
        if (backedUpBytes + size > TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES) break;
        const destination = NodePath.join(staged, relative);
        NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
        NodeFS.copyFileSync(source, destination, NodeFS.constants.COPYFILE_FICLONE);
        backedUpBytes += size;
      }
      NodeFS.rmSync(backup, { recursive: true, force: true });
      NodeFS.renameSync(staged, backup);
    } finally {
      NodeFS.rmSync(staged, { recursive: true, force: true });
    }
  }
  for (const relative of managed) {
    if (!incoming.has(relative)) NodeFS.rmSync(NodePath.join(homeRoot, relative), { force: true });
  }
  NodeFS.mkdirSync(scratch, { recursive: true, mode: 0o700 });
};

const conversationsWithPartialReplies = (
  conversations: TessEntityPortableState["conversations"],
  partialReplies: ReadonlyArray<TessEntityPartialReply>,
): TessEntityPortableState["conversations"] => {
  const next = conversations.map((conversation) => ({
    ...conversation,
    messages: [...conversation.messages],
  }));
  for (const reply of partialReplies) {
    if (reply.partialText.trim().length === 0) continue;
    let conversation = next.find((entry) => entry.sessionId === reply.sessionId);
    if (conversation === undefined) {
      conversation = { sessionId: reply.sessionId, messages: [], updatedAt: reply.interruptedAt };
      next.push(conversation);
    }
    if (
      conversation.messages.some(
        (message) => message.role === "assistant" && message.content === reply.partialText,
      )
    ) {
      continue;
    }
    conversation.messages.push({ role: "assistant", content: reply.partialText });
    conversation.updatedAt = reply.interruptedAt;
  }
  return next;
};

const MERGE_CONFLICT_DIR = ".tess-merge-conflicts";
const MERGE_CONFLICT_KEEP = 5;
const MERGE_CONFLICT_TOTAL_BYTES = 64 * 1024 * 1024;

interface MergeConflictFile {
  readonly id: string;
  readonly at: string;
  readonly sourceHostId: string;
  readonly kind: "settings" | "kernelDatabase";
  readonly sizeBytes: number;
  readonly contentJson: string;
}

const mergeConflictDirFor = (homeRoot: string) => NodePath.join(homeRoot, MERGE_CONFLICT_DIR);

export const listMergeConflictFiles = (
  homeRoot: string,
): ReadonlyArray<{
  readonly id: string;
  readonly at: string;
  readonly kind: "settings" | "kernelDatabase";
  readonly sizeBytes: number;
}> => {
  const dir = mergeConflictDirFor(homeRoot);
  let names: string[];
  try {
    names = NodeFS.readdirSync(dir);
  } catch {
    return [];
  }
  const records: Array<{
    id: string;
    at: string;
    kind: "settings" | "kernelDatabase";
    sizeBytes: number;
  }> = [];
  for (const name of names) {
    // Status reads only the small metadata sidecars, never the full content payloads.
    if (!name.endsWith(".meta.json")) continue;
    try {
      const meta = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8"));
      records.push({ id: meta.id, at: meta.at, kind: meta.kind, sizeBytes: meta.sizeBytes });
    } catch {
      // A partially written metadata file is ignored, never fatal.
    }
  }
  return records.sort((left, right) => left.at.localeCompare(right.at));
};

const readMergeConflictContent = (homeRoot: string, id: string): string | null => {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(NodePath.join(mergeConflictDirFor(homeRoot), `${id}.json`), "utf8"),
    ) as MergeConflictFile;
    return parsed.contentJson;
  } catch {
    return null;
  }
};

export const writeMergeConflict = (
  homeRoot: string,
  input: Omit<MergeConflictFile, "id" | "sizeBytes">,
) => {
  const id = NodeCrypto.createHash("sha256")
    .update(`${input.kind}:${input.contentJson}`)
    .digest("hex");
  const sizeBytes = Buffer.byteLength(input.contentJson, "utf8");
  const record: MergeConflictFile = { ...input, id, sizeBytes };
  const dir = mergeConflictDirFor(homeRoot);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = NodePath.join(dir, `${id}.json`);
  // De-dupe by content hash, but keep an existing copy only if it still parses and its hash
  // matches; a corrupted or torn file is rewritten rather than trusted.
  let existingValid = false;
  if (NodeFS.existsSync(file)) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      existingValid =
        NodeCrypto.createHash("sha256")
          .update(`${parsed.kind}:${parsed.contentJson}`)
          .digest("hex") === id;
    } catch {
      existingValid = false;
    }
  }
  if (!existingValid) {
    // Write-temp-fsync-rename so a crash can never leave a half-written copy under the final name.
    const tmp = NodePath.join(dir, `${id}.json.tmp-${process.pid}`);
    const fd = NodeFS.openSync(tmp, "w", 0o600);
    try {
      NodeFS.writeFileSync(fd, JSON.stringify(record));
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(tmp, file);
  }
  // Metadata sidecar: status reads only this small file, never the big content payload.
  const metadata = { id, at: input.at, kind: input.kind, sizeBytes };
  const metaTmp = NodePath.join(dir, `${id}.meta.json.tmp-${process.pid}`);
  const metaFd = NodeFS.openSync(metaTmp, "w", 0o600);
  try {
    NodeFS.writeFileSync(metaFd, JSON.stringify(metadata));
    NodeFS.fsyncSync(metaFd);
  } finally {
    NodeFS.closeSync(metaFd);
  }
  NodeFS.renameSync(metaTmp, NodePath.join(dir, `${id}.meta.json`));
  // Keep the newest five within a 64 MiB total budget.
  const records = listMergeConflictFiles(homeRoot);
  let total = records.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const kept = records.slice(-MERGE_CONFLICT_KEEP);
  for (const stale of records.slice(0, Math.max(0, records.length - MERGE_CONFLICT_KEEP))) {
    NodeFS.rmSync(NodePath.join(dir, `${stale.id}.json`), { force: true });
    NodeFS.rmSync(NodePath.join(dir, `${stale.id}.meta.json`), { force: true });
    total -= stale.sizeBytes;
  }
  for (const entry of kept) {
    if (total <= MERGE_CONFLICT_TOTAL_BYTES) break;
    NodeFS.rmSync(NodePath.join(dir, `${entry.id}.json`), { force: true });
    NodeFS.rmSync(NodePath.join(dir, `${entry.id}.meta.json`), { force: true });
    total -= entry.sizeBytes;
  }
};

/** The production bridge: runtime memory-in-motion, one consistent kernel database snapshot, and file-backed traces/archives. */
export const layerRuntimeStateProvider = Layer.effect(
  TessEntityStateProvider,
  Effect.gen(function* () {
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    yield* runtime.setMigrationMode(true);
    const kernel = yield* TessKernelService.TessKernelService;
    const proactive = yield* TessProactiveService.TessProactiveService;
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const snapshotLock = yield* Semaphore.make(1);
    const interruptedTurns = yield* Ref.make<
      ReadonlyArray<{
        turnId: string;
        sessionId: string;
        inputPreview: string;
        partialText?: string;
      }>
    >([]);

    const captureKernelDatabase = kernel
      .run((stores) => captureTessDatabaseSnapshot(stores.database))
      .pipe(Effect.mapError((cause) => providerError("capture", cause)));

    const artifactFiles = Effect.gen(function* () {
      const tessDir = path.join(config.stateDir, "tess");
      const archiveDir = path.join(tessDir, "session-archives");
      const files: Array<{ readonly relativePath: string; readonly absolutePath: string }> = [];
      const tracePath = path.join(tessDir, TRACES_ARTIFACT);
      if (
        yield* fs
          .exists(tracePath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)))
      ) {
        files.push({ relativePath: TRACES_ARTIFACT, absolutePath: tracePath });
      }
      const sessionsPath = path.join(tessDir, "sessions.jsonl");
      if (
        yield* fs
          .exists(sessionsPath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)))
      ) {
        files.push({ relativePath: "sessions.jsonl", absolutePath: sessionsPath });
      }
      const archiveEntries = (yield* skipMissingArtifact(fs.readDirectory(archiveDir))) ?? [];
      for (const entry of archiveEntries.sort()) {
        if (entry.endsWith(".json")) {
          files.push({
            relativePath: `session-archives/${entry}`,
            absolutePath: path.join(archiveDir, entry),
          });
        }
      }
      for (const relativePath of TESS_ENTITY_PERSONALITY_ARTIFACTS) {
        const absolutePath = path.join(tessDir, relativePath);
        if (
          yield* fs
            .exists(absolutePath)
            .pipe(Effect.mapError((cause) => providerError("capture", cause)))
        ) {
          files.push({ relativePath, absolutePath });
        }
      }
      const voiceStoreRoot = path.join(tessDir, "voice-stores");
      const voiceStoreFiles = yield* Effect.try({
        try: () => listManagedFiles(voiceStoreRoot, TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES),
        catch: (cause) => providerError("capture", cause),
      });
      for (const relativePath of voiceStoreFiles) {
        files.push({
          relativePath: `${TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX}${relativePath}`,
          absolutePath: path.join(voiceStoreRoot, relativePath),
        });
      }
      const homeRoot = tessHomeRootFor(config.baseDir);
      const homeFiles = yield* Effect.try({
        try: () => listManagedFiles(homeRoot, TESS_ENTITY_HOME_TOTAL_LIMIT_BYTES),
        catch: (cause) => providerError("capture", cause),
      });
      for (const relativePath of homeFiles) {
        files.push({
          relativePath: `${HOME_ARTIFACT_PREFIX}${relativePath}`,
          absolutePath: path.join(homeRoot, relativePath),
        });
      }
      return files;
    });

    /** The last `limit` bytes of a line-oriented file, starting at a whole line. */
    const readTail = (absolutePath: string, limit: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(absolutePath, { flag: "r" });
          const size = Number((yield* file.stat).size);
          if (size <= limit) return yield* fs.readFile(absolutePath);
          const tail = Option.getOrElse(
            yield* file.readAlloc(limit, { position: BigInt(size - limit) }),
            () => new Uint8Array(),
          );
          const firstLineEnd = tail.indexOf(0x0a);
          return firstLineEnd === -1 ? new Uint8Array() : tail.subarray(firstLineEnd + 1);
        }),
      );

    const captureArtifacts = Effect.gen(function* () {
      const nowIso = yield* isoNow;
      const artifacts: TessEntityArtifact[] = [];
      for (const file of yield* artifactFiles) {
        const stats = yield* skipMissingArtifact(fs.stat(file.absolutePath));
        if (stats === undefined) continue;
        const read =
          file.relativePath === TRACES_ARTIFACT
            ? readTail(file.absolutePath, TRACES_CAPTURE_LIMIT_BYTES)
            : fs.readFile(file.absolutePath);
        const bytes = yield* skipMissingArtifact(read);
        if (bytes === undefined) continue;
        const mtimeIso = Option.match(stats.mtime, {
          onNone: () => nowIso,
          onSome: (mtime) => DateTime.formatIso(DateTime.makeUnsafe(mtime)),
        });
        artifacts.push({
          path: file.relativePath,
          sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          bytesBase64: Buffer.from(bytes).toString("base64"),
          updatedAt: mtimeIso,
        });
      }
      return artifacts;
    });

    const portableSettings = Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const secretMarked = mapSettingsSecrets(settings, (secret) =>
        secret.sensitive
          ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
          : { value: secret.value, redacted: false },
      );
      const followedProviders = followHostProviders(secretMarked.providerInstances);
      const portableConnectors = mapSettingsSecretValues(settings, (value, name) =>
        name.startsWith("tess-connector-") && typeof value === "string" && value.length > 0
          ? SECRET_REDACTED
          : value,
      ).tessConnectors;
      return {
        ...(settings.tessSettingsReplayReceipts === undefined
          ? {}
          : { replayReceipts: settings.tessSettingsReplayReceipts }),
        tessConnectors: portableConnectors,
        tessRuntime: {
          ...settings.tessRuntime,
          apiKey:
            typeof settings.tessRuntime.apiKey === "string" &&
            settings.tessRuntime.apiKey.length > 0
              ? SECRET_REDACTED
              : settings.tessRuntime.apiKey,
        },
        tessOwnerSettingsMigrationRevision: settings.tessOwnerSettingsMigrationRevision,
        tessVoiceHudEnabled: settings.tessVoiceHudEnabled,
        tessWakeWordEnabled: settings.tessWakeWordEnabled,
        tessWakeWordSensitivity: settings.tessWakeWordSensitivity,
        tessAutoSpeakResponses: settings.tessAutoSpeakResponses,
        tessFastRuntimeEnabled: settings.tessFastRuntimeEnabled,
        tessVoiceProfile: settings.tessVoiceProfile,
        tessModelSelection: settings.tessModelSelection,
        tessWakeModel: settings.tessWakeModel,
        ttsModelId: settings.ttsModelId,
        ttsOutputTier: settings.ttsOutputTier,
        ttsVoiceId: settings.ttsVoiceId,
        ttsRate: settings.ttsRate,
        ttsDirectionEnabled: settings.ttsDirectionEnabled,
        ttsModelUnloadTimeout: settings.ttsModelUnloadTimeout,
        providerInstances: followedProviders.instances,
        providerSignInOnThisMachine: followedProviders.signInOnThisMachine,
        providerSignInLabel: followedProviders.signInLabel,
      };
    });

    const capture = Effect.gen(function* () {
      const portableRuntime = yield* runtime.exportPortableState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const interrupted = yield* Ref.get(interruptedTurns);
      const turnRefs: ReadonlyArray<TessEntityWorkReference> = interrupted.map((turn) => ({
        workId: turn.turnId,
        kind: "voice_turn" as const,
        label: `Interrupted voice turn: ${turn.inputPreview.slice(0, 80)}`,
        sourceHostId: descriptor.environmentId,
        disposition: "interrupted_at_step_boundary" as const,
        detail:
          "The old host stopped the provider stream at a turn boundary; retry or continue the conversation on the active host.",
      }));
      const confirmationRefs: ReadonlyArray<TessEntityWorkReference> =
        portableRuntime.pendingConfirmations.map((confirmation) => ({
          workId: confirmation.confirmationId,
          kind: "confirmation" as const,
          label: `Pending confirmation for ${confirmation.toolName}`,
          sourceHostId: descriptor.environmentId,
          disposition: "adopted_by_reference" as const,
          detail: confirmation.summary,
        }));
      const sessionStatuses = yield* Effect.forEach(
        portableRuntime.conversations.map((conversation) => conversation.sessionId),
        (sessionId) => runtime.sessionStatus(sessionId),
        { concurrency: 1 },
      );
      const proactiveState = yield* proactive.exportState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const liveState = yield* live.exportState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const kernelDatabase = yield* captureKernelDatabase;
      const artifacts = yield* captureArtifacts;
      const settings = yield* portableSettings;
      const nowMs = yield* Clock.currentTimeMillis;
      const partialReplies: ReadonlyArray<TessEntityPartialReply> = interrupted.map((turn) => ({
        replyId: `partial-${turn.turnId}`,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        input: turn.inputPreview,
        partialText: turn.partialText ?? "",
        interruptedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        generation: 1,
        replayRequested: false,
      }));
      return {
        settings,
        conversations: portableRuntime.conversations,
        sessionStatuses,
        pendingConfirmations: portableRuntime.pendingConfirmations,
        proactive: proactiveState,
        live: liveState,
        work: [...turnRefs, ...confirmationRefs],
        kernelDatabase,
        artifacts,
        partialReplies,
        erasureTombstones: [],
      } satisfies TessEntityPortableState;
    }).pipe(
      Effect.mapError((cause) =>
        isStateProviderError(cause) ? cause : providerError("capture", cause),
      ),
    );

    // Everything a capture would carry except live awareness, traces and session idle time, which
    // change constantly, read without copying the database or any artifact.
    const changeSignature = Effect.gen(function* () {
      const portableRuntime = yield* runtime.exportPortableState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const sessionStates = yield* Effect.forEach(
        portableRuntime.conversations.map((conversation) => conversation.sessionId),
        (sessionId) =>
          Effect.map(runtime.sessionStatus(sessionId), (status) => [
            status.state,
            status.maintainSession,
            status.promptExpiresAt,
          ]),
        { concurrency: 1 },
      );
      const proactiveState = yield* proactive.exportState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const kernelChanges = yield* kernel
        .run((stores) => [
          stores.database.sql.prepare("SELECT total_changes() AS changes").get(),
          stores.database.sql.prepare("PRAGMA data_version").get(),
        ])
        .pipe(Effect.mapError((cause) => providerError("capture", cause)));
      const files: Array<readonly [string, number, number]> = [];
      for (const file of yield* artifactFiles) {
        if (file.relativePath === TRACES_ARTIFACT) continue;
        const stats = yield* skipMissingArtifact(fs.stat(file.absolutePath));
        if (stats === undefined) continue;
        files.push([
          file.relativePath,
          Number(stats.size),
          Option.match(stats.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() }),
        ]);
      }
      return signatureOf([
        portableRuntime.conversations,
        portableRuntime.pendingConfirmations,
        sessionStates,
        (yield* Ref.get(interruptedTurns)).map((turn) => turn.turnId),
        proactiveState,
        yield* portableSettings,
        kernelChanges,
        files,
      ]);
    }).pipe(
      Effect.mapError((cause) =>
        isStateProviderError(cause) ? cause : providerError("capture", cause),
      ),
    );

    const readHomeFile = (destination: string) =>
      fs.readFile(destination).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
    const restoreHomeArtifact = Effect.fn("TessEntityStateProvider.restoreHomeArtifact")(function* (
      destination: string,
      directory: string,
      bytes: Buffer,
    ) {
      const existing = yield* readHomeFile(destination);
      if (existing !== undefined && bytes.equals(existing)) return;
      const mode = existing === undefined ? 0o600 : (yield* fs.stat(destination)).mode & 0o777;
      const tempDirectory = yield* fs.makeTempDirectoryScoped({
        directory,
        prefix: ".tess-restore-",
      });
      const tempFile = path.join(tempDirectory, "artifact");
      yield* fs.writeFile(tempFile, bytes, { mode: 0o600 });
      yield* fs.chmod(tempFile, mode);
      yield* fs.rename(tempFile, destination);
    }, Effect.scoped);

    const restoreArtifacts = Effect.fn("TessEntityStateProvider.restoreArtifacts")(
      function* (artifacts: ReadonlyArray<TessEntityArtifact>) {
        const tessDir = path.join(config.stateDir, "tess");
        const archiveDir = path.join(tessDir, "session-archives");
        const decoded = yield* Effect.forEach(
          artifacts,
          (artifact) =>
            Effect.gen(function* () {
              const archiveFile = artifact.path.match(/^session-archives\/[^\\/]+\.json$/);
              const homeArtifact = artifact.path.startsWith(HOME_ARTIFACT_PREFIX);
              const voiceStoreArtifact = artifact.path.startsWith(
                TESS_ENTITY_VOICE_STORE_ARTIFACT_PREFIX,
              );
              const expectedPath =
                artifact.path === "traces.jsonl" ||
                artifact.path === "sessions.jsonl" ||
                artifact.path === "mind.json" ||
                artifact.path === "dream-journal.jsonl" ||
                artifact.path === "rsi-ledger.jsonl" ||
                archiveFile !== null ||
                homeArtifact ||
                voiceStoreArtifact;
              if (!safeArtifactPath(artifact.path) || !expectedPath) {
                return yield* providerError("restore", `Unsafe artifact path ${artifact.path}`);
              }
              const bytes = Buffer.from(artifact.bytesBase64, "base64");
              if (homeArtifact && bytes.length > HOME_FILE_LIMIT_BYTES) {
                return yield* providerError(
                  "restore",
                  `Tess home artifact ${artifact.path} exceeds 8 MiB.`,
                );
              }
              const actual = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
              if (actual !== artifact.sha256) {
                return yield* providerError(
                  "restore",
                  `Artifact ${artifact.path} failed its checksum.`,
                );
              }
              return { artifact, bytes };
            }),
          { concurrency: 1 },
        );

        for (const file of [
          "traces.jsonl",
          "sessions.jsonl",
          "mind.json",
          "dream-journal.jsonl",
          "rsi-ledger.jsonl",
        ]) {
          yield* fs.remove(path.join(tessDir, file), { force: true });
        }
        const archiveExists = yield* fs.exists(archiveDir);
        if (archiveExists) {
          const entries = yield* fs.readDirectory(archiveDir);
          for (const entry of entries) {
            if (entry.endsWith(".json")) {
              yield* fs.remove(path.join(archiveDir, entry), { force: true });
            }
          }
        }

        const voiceStoreRoot = path.join(tessDir, "voice-stores");
        if (NodeFS.existsSync(voiceStoreRoot)) {
          yield* Effect.try({
            try: () => NodeFS.rmSync(voiceStoreRoot, { recursive: true, force: true }),
            catch: (cause) => providerError("restore", cause),
          });
        }

        const homeRoot = tessHomeRootFor(config.baseDir);
        const homeFiles = decoded.filter(({ artifact }) =>
          artifact.path.startsWith(HOME_ARTIFACT_PREFIX),
        );
        const homeArtifacts = new Set(
          homeFiles.map(({ artifact }) => artifact.path.slice(HOME_ARTIFACT_PREFIX.length)),
        );
        // Replaying a snapshot must not replace the last pre-migration backup with a copy of itself.
        const sameFiles =
          homeArtifacts.size > 0 &&
          (yield* Effect.try({
            try: () => {
              if (
                !NodeFS.lstatSync(homeRoot, { throwIfNoEntry: false })?.isDirectory() ||
                !NodeFS.lstatSync(path.join(homeRoot, "scratch"), {
                  throwIfNoEntry: false,
                })?.isDirectory()
              )
                return false;
              const managed = listManagedFiles(homeRoot);
              return (
                managed.length === homeArtifacts.size &&
                managed.every((relative) => homeArtifacts.has(relative))
              );
            },
            catch: (cause) => providerError("restore", cause),
          }));
        const unchanged =
          sameFiles &&
          (yield* Effect.forEach(
            homeFiles,
            ({ artifact, bytes }) =>
              readHomeFile(
                path.join(homeRoot, artifact.path.slice(HOME_ARTIFACT_PREFIX.length)),
              ).pipe(Effect.map((existing) => existing !== undefined && bytes.equals(existing))),
            { concurrency: 6 },
          )).every(Boolean);
        if (homeArtifacts.size > 0 && !unchanged) {
          yield* Effect.try({
            try: () => prepareRestoredTessHome(homeRoot, homeArtifacts),
            catch: (cause) => providerError("restore", cause),
          });
        }
        for (const { artifact, bytes } of decoded) {
          const homeArtifact = artifact.path.startsWith(HOME_ARTIFACT_PREFIX);
          if (homeArtifact && unchanged) continue;
          const destination = homeArtifact
            ? path.join(homeRoot, artifact.path.slice(HOME_ARTIFACT_PREFIX.length))
            : path.join(tessDir, artifact.path);
          const directory = path.dirname(destination);
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* homeArtifact
            ? restoreHomeArtifact(destination, directory, bytes)
            : fs.writeFile(destination, bytes);
        }
      },
      Effect.mapError((cause) =>
        isStateProviderError(cause) ? cause : providerError("restore", cause),
      ),
    );

    const restore = Effect.fn("TessEntityStateProvider.restore")(
      function* (state: TessEntityPortableState) {
        yield* runtime
          .importPortableState({
            conversations: conversationsWithPartialReplies(
              state.conversations,
              state.partialReplies,
            ),
            pendingConfirmations: state.pendingConfirmations,
            activeTurns: [],
          })
          .pipe(Effect.mapError((cause) => providerError("restore", cause)));
        yield* proactive
          .importState(state.proactive)
          .pipe(Effect.mapError((cause) => providerError("restore", cause)));
        yield* live
          .importState(state.live)
          .pipe(Effect.mapError((cause) => providerError("restore", cause)));
        if (state.kernelDatabase !== undefined) {
          yield* kernel
            .run((stores) => restoreTessDatabaseSnapshot(stores.database, state.kernelDatabase!))
            .pipe(Effect.mapError((cause) => providerError("restore", cause)));
        }
        yield* restoreArtifacts(state.artifacts);
        if (state.settings !== undefined) {
          yield* serverSettings
            .updateSettings(
              {
                tessRuntime: state.settings.tessRuntime,
                ...(state.settings.tessConnectors === undefined
                  ? {}
                  : { tessConnectors: state.settings.tessConnectors }),
                tessOwnerSettingsMigrationRevision:
                  state.settings.tessOwnerSettingsMigrationRevision,
                tessVoiceHudEnabled: state.settings.tessVoiceHudEnabled,
                tessWakeWordEnabled: state.settings.tessWakeWordEnabled,
                tessWakeWordSensitivity: state.settings.tessWakeWordSensitivity,
                tessAutoSpeakResponses: state.settings.tessAutoSpeakResponses,
                tessFastRuntimeEnabled: state.settings.tessFastRuntimeEnabled,
                tessVoiceProfile: state.settings.tessVoiceProfile,
                tessModelSelection: state.settings.tessModelSelection,
                tessWakeModel: state.settings.tessWakeModel,
                ttsModelId: state.settings.ttsModelId,
                ttsOutputTier: state.settings.ttsOutputTier,
                ttsVoiceId: state.settings.ttsVoiceId,
                ttsRate: state.settings.ttsRate,
                ...(state.settings.ttsDirectionEnabled === undefined
                  ? {}
                  : { ttsDirectionEnabled: state.settings.ttsDirectionEnabled }),
                ttsModelUnloadTimeout: state.settings.ttsModelUnloadTimeout,
                ...(state.settings.providerInstances === undefined
                  ? {}
                  : { providerInstances: state.settings.providerInstances }),
              },
              { restoreReplayReceipts: state.settings.replayReceipts ?? {} },
            )
            .pipe(Effect.mapError((cause) => providerError("restore", cause)));
          if (state.settings.providerInstances !== undefined) {
            const current = yield* serverSettings.getSettings.pipe(
              Effect.mapError((cause) => providerError("restore", cause)),
            );
            const completions = missingProviderSecretMarkers(
              current,
              state.settings.providerInstances,
            );
            yield* Effect.forEach(
              completions,
              ({ instanceId, instance }) =>
                serverSettings
                  .updateProviderInstance({ operation: "upsert", instanceId, instance }, {})
                  .pipe(Effect.mapError((cause) => providerError("restore", cause))),
              { discard: true, concurrency: 1 },
            );
          }
        }
      },
      (effect) => snapshotLock.withPermit(effect),
    );

    return TessEntityStateProvider.of({
      capture: snapshotLock.withPermit(capture),
      changeSignature,
      restore,
      quiesce: Effect.gen(function* () {
        const portableRuntime = yield* runtime.quiesceForMigration.pipe(
          Effect.mapError((cause) => providerError("quiesce", cause)),
        );
        yield* Ref.set(interruptedTurns, portableRuntime.activeTurns);
      }),
      activate: runtime.setMigrationMode(false).pipe(
        Effect.andThen(Ref.set(interruptedTurns, [])),
        Effect.mapError((cause) => providerError("activate", cause)),
      ),
      deactivate: runtime
        .setMigrationMode(true)
        .pipe(Effect.mapError((cause) => providerError("deactivate", cause))),
      recordOfflineMergeConflict: Effect.fn("TessEntityStateProvider.recordOfflineMergeConflict")(
        (input) =>
          Effect.try({
            try: () => writeMergeConflict(tessHomeRootFor(config.baseDir), input),
            catch: (cause) => providerError("capture", cause),
          }),
      ),
      listOfflineMergeConflicts: Effect.try({
        try: () => listMergeConflictFiles(tessHomeRootFor(config.baseDir)),
        catch: (cause) => providerError("capture", cause),
      }),
      readOfflineMergeConflict: Effect.fn("TessEntityStateProvider.readOfflineMergeConflict")(
        (id) =>
          Effect.try({
            try: () => readMergeConflictContent(tessHomeRootFor(config.baseDir), id),
            catch: (cause) => providerError("capture", cause),
          }),
      ),
      exportConnectorSecrets: Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings;
        const instanceIds = Object.keys(settings.providerInstances);
        const optedOutInstanceIds = new Set(
          instanceIds.filter(
            (instanceId) =>
              !resolveProviderInstanceSyncToLinkedMachines(
                settings.providerInstances[
                  instanceId as keyof typeof settings.providerInstances
                ] ?? { syncToLinkedMachines: true },
              ),
          ),
        );
        const slots: Array<{ secretName: string; value: string }> = [];
        mapSettingsSecretValues(settings, (value, secretName) => {
          const instanceId = providerSecretSlotInstanceId(secretName, instanceIds);
          const providerSyncAllowed =
            isProviderSecretSlot(secretName) &&
            (instanceId === undefined || !optedOutInstanceIds.has(instanceId));
          if (
            (secretName.startsWith("tess-connector-") ||
              secretName === tessRuntimeSecretName("apiKey") ||
              providerSyncAllowed) &&
            typeof value === "string" &&
            value.length > 0
          ) {
            slots.push({ secretName, value });
          }
          return value;
        });
        const exported = yield* Effect.forEach(
          slots,
          Effect.fnUntraced(function* ({ secretName, value: apiKey }) {
            const value =
              apiKey !== SECRET_REDACTED
                ? Option.some(Buffer.from(apiKey, "utf8"))
                : yield* secretStore.get(secretName);
            // An empty stored value is never exported: it would erase a good key on the peer.
            return Option.isSome(value) && value.value.length > 0
              ? [{ secretName, valueBase64: Buffer.from(value.value).toString("base64") }]
              : [];
          }),
        );
        return exported.flat();
      }).pipe(Effect.mapError((cause) => providerError("capture", cause))),
      importConnectorSecrets: Effect.fn("TessEntityStateProvider.importConnectorSecrets")(
        function* (secrets) {
          const current = yield* serverSettings.getSettings.pipe(Effect.option);
          const instanceIds = Option.isSome(current)
            ? Object.keys(current.value.providerInstances)
            : [];
          const removedInstanceIds = new Set<string>(
            Option.isSome(current) ? current.value.removedProviderInstanceIds : [],
          );
          const knownInstanceIds = Option.isSome(current)
            ? [...instanceIds, ...current.value.removedProviderInstanceIds]
            : [];
          const optedOutInstanceIds = new Set(
            Option.isSome(current)
              ? instanceIds.filter(
                  (instanceId) =>
                    !resolveProviderInstanceSyncToLinkedMachines(
                      current.value.providerInstances[
                        instanceId as keyof typeof current.value.providerInstances
                      ] ?? { syncToLinkedMachines: true },
                    ),
                )
              : [],
          );
          const referencedSecretSlots = new Set<string>();
          if (Option.isSome(current)) {
            mapSettingsSecretValues(current.value, (value, secretName) => {
              if (isSecretReference(value)) referencedSecretSlots.add(secretName);
              return value;
            });
          }
          const written = yield* Effect.forEach(
            secrets,
            (secret) => {
              const instanceId = providerSecretSlotInstanceId(secret.secretName, knownInstanceIds);
              const providerSlot = isProviderSecretSlot(secret.secretName);
              const withheld =
                providerSlot &&
                instanceId !== undefined &&
                (removedInstanceIds.has(instanceId) ||
                  optedOutInstanceIds.has(instanceId) ||
                  referencedSecretSlots.has(secret.secretName));
              const allowed =
                secret.secretName === tessRuntimeSecretName("apiKey") ||
                secret.secretName.startsWith("tess-connector-") ||
                providerSlot;
              const bytes = Buffer.from(secret.valueBase64, "base64");
              // An empty incoming value never overwrites a stored credential.
              if (bytes.length === 0) return Effect.succeed(false);
              if (withheld) return Effect.succeed(false);
              return allowed
                ? secretStore.set(secret.secretName, bytes).pipe(
                    Effect.mapError((cause) => providerError("restore", cause)),
                    Effect.as(true),
                  )
                : providerError("restore", `Refused non-Tess secret slot ${secret.secretName}`);
            },
            { concurrency: 1 },
          );
          if (secrets.some((secret) => secret.secretName === tessRuntimeSecretName("apiKey"))) {
            yield* serverSettings
              .updateSettings({ tessRuntime: { apiKey: SECRET_REDACTED } })
              .pipe(Effect.mapError((cause) => providerError("restore", cause)));
          }
          if (written.some(Boolean)) {
            yield* serverSettings.refreshSettingsSecrets.pipe(
              Effect.mapError((cause) => providerError("restore", cause)),
            );
          }
        },
      ),
    });
  }),
);
