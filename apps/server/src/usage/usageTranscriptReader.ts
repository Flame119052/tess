// oxlint-disable effecttsgo/node-builtin-import -- node:fs buffer streaming over ~1.4 GB of transcripts is ~10x cheaper than materializing files
// Cold windows span ~1.4 GB/1,500 files; node:fs buffer streaming is ~10x cheaper than materializing files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import type { TranscriptUsageFormat, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { createStreamingJsonProjector } from "./usageJsonProjector.ts";

export function hashCacheDiscriminator(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

export interface TranscriptFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** Resume only if the same file's bytes before resumeOffset match the guard hash; rewritten files would corrupt totals. */
export interface TranscriptParsePosition {
  /** Device and inode, so a file renamed over the path never resumes on a matching guard. */
  readonly fileId?: string;
  readonly resumeOffset: number;
  readonly guardLength: number;
  readonly guardHash: number;
  readonly state: unknown;
}

export interface TranscriptParseResult {
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay outside records/position so the next scan rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Timestamps, including tentative tail diagnostics; position.state only includes committed lines. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
  readonly resumed: boolean;
}

export const GUARD_LENGTH = 64;
const STREAMING_THRESHOLD_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
const STAT_CONCURRENCY = 32;
const WALK_CONCURRENCY = 16;
// Measured about 3x faster than the promise API's stat across 20,000 transcripts.
const statFile = NodeUtil.promisify(NodeFS.stat);
const CARRIAGE_RETURN = 0x0d;

function fnv1a(buffer: Buffer): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < buffer.length; index += 1) {
    hash ^= buffer[index]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Skips Grok logs without usage; preserves readdir order for first-seen deduplication. */
export async function listTranscriptFiles(
  root: string,
  sinceMs: number,
  options?: { readonly fileName?: string },
): Promise<{
  readonly files: readonly TranscriptFile[];
  readonly allFiles: readonly TranscriptFile[];
  readonly walked: readonly string[];
  readonly failedPaths: number;
}> {
  const fileName = options?.fileName;
  let failedPaths = 0;
  let reading = 0;
  const waiting: Array<() => void> = [];
  // Sibling directories read together; each returns its own list so the result keeps readdir order.
  const walk = async (dir: string): Promise<readonly string[]> => {
    if (reading < WALK_CONCURRENCY) reading += 1;
    else await new Promise<void>((resume) => waiting.push(resume));
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      failedPaths += 1;
      return [];
    } finally {
      // A waiting directory takes over this slot, so the count only drops when none waits.
      const next = waiting.shift();
      if (next === undefined) reading -= 1;
      else next();
    }
    const direct: string[] = [];
    let subdirs:
      | Array<{ readonly insertAt: number; readonly promise: Promise<readonly string[]> }>
      | undefined;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const child = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        (subdirs ??= []).push({ insertAt: direct.length, promise: walk(child) });
      } else if (
        fileName !== undefined
          ? entry.name === fileName
          : entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst")
      ) {
        direct.push(child);
      }
    }
    if (subdirs === undefined) return direct;
    const resolved = await Promise.all(subdirs.map((sub) => sub.promise));
    const out: string[] = [];
    let cursor = 0;
    for (let i = 0; i < subdirs.length; i += 1) {
      const stop = subdirs[i]!.insertAt;
      while (cursor < stop) out.push(direct[cursor++]!);
      for (const item of resolved[i]!) out.push(item);
    }
    while (cursor < direct.length) out.push(direct[cursor++]!);
    return out;
  };
  const candidates = await walk(root);

  const allFound: Array<TranscriptFile | undefined> = Array.from({ length: candidates.length });
  let nextIndex = 0;
  const statQueued = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      if (index >= candidates.length) return;
      nextIndex = index + 1;
      const path = candidates[index]!;
      try {
        const stats = await statFile(path);
        // Opening a FIFO or device for reading can block forever; stat still follows symlinks.
        if (stats.isFile()) {
          allFound[index] = { path, size: stats.size, mtimeMs: stats.mtimeMs };
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          failedPaths += 1;
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STAT_CONCURRENCY, candidates.length) }, statQueued),
  );
  const allFiles: TranscriptFile[] = [];
  const files: TranscriptFile[] = [];
  for (let i = 0; i < allFound.length; i += 1) {
    const file = allFound[i];
    if (file === undefined) continue;
    allFiles.push(file);
    if (file.mtimeMs >= sinceMs) files.push(file);
  }
  return { files, allFiles, walked: candidates, failedPaths };
}

export async function readDirectoryVolumeId(path: string): Promise<string> {
  try {
    const stats = await NodeFSP.stat(path);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return "";
  }
}

/**
 * Set by the desktop app, from a value it persists, on its Windows server and
 * the WSL server it manages, so both can name one Windows directory alike
 * without merging separate machines that share a hostname and path.
 */
export const DESKTOP_HOST_SCOPE_ENV = "T3CODE_DESKTOP_HOST_SCOPE";

const MOUNT_FIELD_ESCAPE = /\\([0-7]{3})/g;
const WINDOWS_ROOT = /^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)\\?$/;

const unescapeMountField = (field: string) =>
  field.replace(MOUNT_FIELD_ESCAPE, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

const normalizeWindowsPath = (path: string) =>
  (/^[a-z]:/.test(path) ? path[0]!.toUpperCase() + path.slice(1) : path).replace(/\\$/, "");

/**
 * The Windows directory behind the deepest mount holding `dir`, read from
 * `/proc/self/mountinfo` so a custom automount root resolves and an ext4
 * mount under `/mnt` never passes for a drive.
 */
function windowsMountFor(
  mountInfo: string,
  dir: string,
): { readonly mountPoint: string; readonly windowsRoot: string } | undefined {
  let deepest: { mountPoint: string; windowsRoot: string | undefined } | undefined;
  for (const line of mountInfo.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const mountPoint = unescapeMountField(fields[4] ?? "");
    const contains =
      mountPoint === "/" ||
      dir === mountPoint ||
      dir.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    if (!contains || (deepest !== undefined && deepest.mountPoint.length > mountPoint.length)) {
      continue;
    }
    // WSL2 mounts drives over 9p with `aname=drvfs;path=C:\`; WSL1 as `drvfs`.
    const options = (fields[separator + 3] ?? "").split(/[,;]/);
    const source = options.includes("aname=drvfs")
      ? options.find((option) => option.startsWith("path="))?.slice("path=".length)
      : fields[separator + 1] === "drvfs"
        ? unescapeMountField(fields[separator + 2] ?? "")
        : undefined;
    const root = unescapeMountField(fields[3] ?? "/")
      .split("/")
      .filter(Boolean);
    deepest = {
      mountPoint,
      windowsRoot:
        source !== undefined && WINDOWS_ROOT.test(source)
          ? [normalizeWindowsPath(source), ...root].join("\\")
          : undefined,
    };
  }
  return deepest?.windowsRoot === undefined
    ? undefined
    : { mountPoint: deepest.mountPoint, windowsRoot: deepest.windowsRoot };
}

/**
 * drvfs keeps the casing a path was typed with, while Windows reports the
 * on-disk names. Read those names rather than folding case, which would join
 * distinct entries of a case-sensitive directory.
 */
async function onDiskNames(
  mountPoint: string,
  parts: readonly string[],
): Promise<string[] | undefined> {
  const names: string[] = [];
  let current = mountPoint;
  for (const part of parts) {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(current);
    } catch {
      return undefined;
    }
    const folded = part.toUpperCase();
    const [name, ...others] = entries.includes(part)
      ? [part]
      : entries.filter((entry) => entry.toUpperCase() === folded);
    if (name === undefined || others.length > 0) return undefined;
    names.push(name);
    current = NodePath.posix.join(current, name);
  }
  return names;
}

export function physicalSourceIdOf(scope: string, windowsPath: string): string {
  return NodeCrypto.createHash("sha256")
    .update(`${scope}\0${windowsPath}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Identifies a Windows directory the same way from the Windows server and from
 * a WSL server reading it through drvfs. Directories that are not Windows
 * backed, and servers the desktop app did not start, get none.
 */
export async function readPhysicalSourceId(
  dir: string,
  scope: string | undefined,
  platform: NodeJS.Platform,
  mountInfoPath = "/proc/self/mountinfo",
): Promise<string | undefined> {
  if (scope === undefined || scope.length === 0) return undefined;
  try {
    if (platform === "win32") {
      // The native realpath reports on-disk casing; the JS one keeps the input's.
      return physicalSourceIdOf(scope, normalizeWindowsPath(await NodeFSP.realpath(dir)));
    }
    if (platform !== "linux") return undefined;
    const mount = windowsMountFor(await NodeFSP.readFile(mountInfoPath, "utf8"), dir);
    if (mount === undefined) return undefined;
    const names = await onDiskNames(
      mount.mountPoint,
      dir.slice(mount.mountPoint.length).split("/").filter(Boolean),
    );
    return names === undefined
      ? undefined
      : physicalSourceIdOf(scope, [mount.windowsRoot, ...names].join("\\"));
  } catch {
    return undefined;
  }
}

async function guardMatches(
  handle: NodeFSP.FileHandle,
  position: TranscriptParsePosition,
): Promise<boolean> {
  if (position.guardLength <= 0 || position.guardLength > GUARD_LENGTH) return false;
  try {
    const window = Buffer.alloc(position.guardLength);
    const { bytesRead } = await handle.read(
      window,
      0,
      position.guardLength,
      position.resumeOffset - position.guardLength,
    );
    return bytesRead === position.guardLength && fnv1a(window) === position.guardHash;
  } catch {
    return false;
  }
}

/** Plain files reuse one buffer, so a chunk is only valid until the next one is requested. */
async function* readChunks(
  handle: NodeFSP.FileHandle,
  start: number,
  compressed: boolean,
): AsyncGenerator<Buffer> {
  if (compressed) {
    // Compressed snapshots cache a full parse; decoded byte offsets cannot
    // resume the compressed input.
    yield* handle
      .createReadStream({ start, autoClose: true, highWaterMark: READ_CHUNK_BYTES })
      .compose(NodeZlib.createZstdDecompress());
    return;
  }
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  for (let position = start; ;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

// Match ASCII markers as raw bytes: UTF-8 cannot false-match them mid-sequence, and no line string is allocated.
function transcriptLineGate(markers: readonly [string, ...string[]]) {
  const needles = markers.map((marker) => Buffer.from(marker));
  return (line: Buffer) => needles.some((needle) => line.includes(needle));
}

interface CompiledFormatHelpers<State = unknown> {
  readonly decodeState: ((input: unknown) => Option.Option<State>) | undefined;
  readonly encodeState: ((input: State) => unknown) | undefined;
  readonly mightCarryUsage: (line: Buffer) => boolean;
}

const formatHelpersCache = new WeakMap<object, CompiledFormatHelpers<never>>();

function formatHelpersFor<State>(
  format: TranscriptUsageFormat<State>,
): CompiledFormatHelpers<State> {
  const cached = formatHelpersCache.get(format) as CompiledFormatHelpers<State> | undefined;
  if (cached !== undefined) return cached;
  const codec = format.state;
  const encodeState = codec === undefined ? undefined : Schema.encodeSync(codec.schema);
  const created: CompiledFormatHelpers<State> = {
    decodeState: codec === undefined ? undefined : Schema.decodeUnknownOption(codec.schema),
    encodeState: encodeState === undefined ? undefined : (value) => encodeState(value),
    mightCarryUsage: transcriptLineGate(format.usageMarkers),
  };
  formatHelpersCache.set(format, created as unknown as CompiledFormatHelpers<never>);
  return created;
}

/** Returns null on read failure; caching it as empty would hide usage until size/mtime changes. */
export async function readTranscriptRecords<State>(
  filePath: string,
  format: TranscriptUsageFormat<State>,
  resumeFrom?: TranscriptParsePosition,
  options?: { readonly streamingThresholdBytes?: number },
): Promise<TranscriptParseResult | null> {
  const streamingThresholdBytes = options?.streamingThresholdBytes ?? STREAMING_THRESHOLD_BYTES;
  const compressed = filePath.endsWith(".jsonl.zst");
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(filePath, "r");
  } catch {
    return null;
  }

  try {
    const codec = format.state;
    const { decodeState, encodeState, mightCarryUsage } = formatHelpersFor(format);
    let state = codec === undefined ? (undefined as State) : codec.initial();
    const stats = await handle.stat({ bigint: true });
    const fileId = `${stats.dev}:${stats.ino}`;
    let resumed = false;
    let start = 0;
    const savedState =
      resumeFrom === undefined || decodeState === undefined || resumeFrom.state === null
        ? Option.none()
        : (decodeState(resumeFrom.state) as Option.Option<State>);
    if (
      !compressed &&
      resumeFrom !== undefined &&
      resumeFrom.fileId === fileId &&
      resumeFrom.resumeOffset > 0 &&
      (codec === undefined || Option.isSome(savedState)) &&
      (await guardMatches(handle, resumeFrom))
    ) {
      if (Option.isSome(savedState)) state = savedState.value;
      start = resumeFrom.resumeOffset;
      resumed = true;
    }

    const trimCarriageReturn = (lineBuffer: Buffer): Buffer =>
      lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === CARRIAGE_RETURN
        ? lineBuffer.subarray(0, -1)
        : lineBuffer;

    const parseLine = (lineBuffer: Buffer, lineState: State, out: UsageRecord[]): void => {
      if (!mightCarryUsage(lineBuffer)) return;
      const trimmed = trimCarriageReturn(lineBuffer);
      for (const record of format.parseLine(trimmed.toString("utf8"), lineState)) out.push(record);
    };

    const records: UsageRecord[] = [];
    let resumeOffset = start;
    let scanOffset = start;
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let streaming: ReturnType<typeof createStreamingJsonProjector> | undefined;

    // Keep the trailing GUARD_LENGTH bytes of committed lines in memory to skip a final pread syscall.
    const guardBuf = compressed ? undefined : Buffer.allocUnsafe(GUARD_LENGTH);
    const prevChunkTail = compressed ? undefined : Buffer.allocUnsafe(GUARD_LENGTH);
    let prevTailLen = 0;
    let guardValid = false;

    const append = (segment: Buffer) => {
      if (!streaming && pendingBytes + segment.length <= streamingThresholdBytes) {
        // Copy: the next read overwrites the chunk this segment points into.
        if (segment.length > 0) pendingChunks.push(Buffer.from(segment));
        pendingBytes += segment.length;
        return;
      }
      if (!streaming) {
        streaming = createStreamingJsonProjector(format.selectFields);
        for (const pending of pendingChunks) streaming.write(pending);
        pendingChunks = [];
        pendingBytes = 0;
      }
      if (segment.length > 0) streaming.write(segment);
    };
    const finish = (lineState: State, out: UsageRecord[]) => {
      if (streaming) {
        const projected = streaming.finish();
        for (const record of format.parseProjected(projected, lineState)) out.push(record);
      } else if (pendingBytes > 0) {
        const line =
          pendingChunks.length === 1
            ? pendingChunks[0]!
            : Buffer.concat(pendingChunks, pendingBytes);
        parseLine(line, lineState, out);
      }
      pendingChunks = [];
      pendingBytes = 0;
      streaming = undefined;
    };
    for await (const chunk of readChunks(handle, start, compressed)) {
      let lineStart = 0;
      let lastCommittedInChunk = 0;
      while (lineStart < chunk.length) {
        const newlineIndex = chunk.indexOf(NEWLINE, lineStart);
        if (newlineIndex === -1) {
          append(chunk.subarray(lineStart));
          break;
        }
        if (!streaming && pendingBytes === 0) {
          parseLine(chunk.subarray(lineStart, newlineIndex), state, records);
        } else {
          append(chunk.subarray(lineStart, newlineIndex));
          finish(state, records);
        }
        lineStart = newlineIndex + 1;
        lastCommittedInChunk = lineStart;
        resumeOffset = scanOffset + lineStart;
      }
      if (!compressed && guardBuf !== undefined && prevChunkTail !== undefined) {
        if (lastCommittedInChunk > 0) {
          if (lastCommittedInChunk >= GUARD_LENGTH) {
            chunk.copy(guardBuf, 0, lastCommittedInChunk - GUARD_LENGTH, lastCommittedInChunk);
            guardValid = true;
          } else {
            const neededFromPrev = Math.min(GUARD_LENGTH, resumeOffset) - lastCommittedInChunk;
            if (neededFromPrev <= prevTailLen) {
              if (neededFromPrev > 0) {
                prevChunkTail.copy(guardBuf, 0, prevTailLen - neededFromPrev, prevTailLen);
              }
              chunk.copy(guardBuf, neededFromPrev, 0, lastCommittedInChunk);
              guardValid = true;
            } else {
              guardValid = false;
            }
          }
        }
        if (chunk.length >= GUARD_LENGTH) {
          chunk.copy(prevChunkTail, 0, chunk.length - GUARD_LENGTH, chunk.length);
          prevTailLen = GUARD_LENGTH;
        } else if (chunk.length > 0) {
          const keepPrev = Math.min(prevTailLen, GUARD_LENGTH - chunk.length);
          if (keepPrev > 0) {
            prevChunkTail.copyWithin(0, prevTailLen - keepPrev, prevTailLen);
          }
          chunk.copy(prevChunkTail, keepPrev, 0, chunk.length);
          prevTailLen = keepPrev + chunk.length;
        }
      }
      scanOffset += chunk.length;
    }

    // Parse unfinished tails against copied state so the next scan can replay from resumeOffset.
    const encodedState = encodeState === undefined ? null : encodeState(state);
    const tailRecords: UsageRecord[] = [];
    const hasPendingTail = streaming !== undefined || pendingBytes > 0;
    const tailState =
      !hasPendingTail || decodeState === undefined
        ? state
        : (Option.getOrThrow(decodeState(encodedState)) as State);
    if (hasPendingTail) finish(tailState, tailRecords);

    const guardLength = compressed ? 0 : Math.min(GUARD_LENGTH, resumeOffset);
    let guardHash = 0;
    if (guardLength > 0) {
      if (resumed && resumeOffset === start && resumeFrom !== undefined) {
        guardHash = resumeFrom.guardHash;
      } else if (guardValid && guardBuf !== undefined) {
        guardHash = fnv1a(
          guardLength === GUARD_LENGTH ? guardBuf : guardBuf.subarray(0, guardLength),
        );
      } else {
        const window = Buffer.alloc(guardLength);
        await handle.read(window, 0, guardLength, resumeOffset - guardLength);
        guardHash = fnv1a(window);
      }
    }

    return {
      records,
      tailRecords,
      malformedRecords: format.readMalformedRecords?.(tailState) ?? [],
      position: {
        fileId,
        resumeOffset: compressed ? 0 : resumeOffset,
        guardLength,
        guardHash,
        state: encodedState,
      },
      resumed,
    };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
