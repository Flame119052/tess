// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off globalFetchInEffect:off -- artifact downloads perform streaming file/network work directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ArtifactDownloadError extends Schema.TaggedError<ArtifactDownloadError>()(
  "ArtifactDownloadError",
  {
    url: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isArtifactDownloadError = Schema.is(ArtifactDownloadError);
const GIB = 1024 * 1024 * 1024;
const MAX_ATTEMPTS = 3;

/** The disk margin is the smaller of 2 GiB or 20% of the planned install size. */
export const computeMarginBytes = (requiredBytes: number): number =>
  Math.min(2 * GIB, Math.ceil(requiredBytes * 0.2));

/** `T3_TESS_SETUP_MARGIN_BYTES` overrides the margin so the disk guard can be exercised in dev
 * and tests without filling a disk. */
export const setupMarginBytes = (requiredBytes: number): number => {
  const override = process.env.T3_TESS_SETUP_MARGIN_BYTES;
  if (override !== undefined && override.trim().length > 0) {
    const parsed = Number(override);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return computeMarginBytes(requiredBytes);
};

/** Dev-only override: `T3_TESS_ARTIFACT_BASE_URL` rewrites the origin of every http artifact
 * URL (keeping the path) so setup can run against a local stub server instead of downloading
 * real multi-hundred-MB models. Never set in production. */
export const resolveArtifactUrl = (url: string): string => {
  const base = process.env.T3_TESS_ARTIFACT_BASE_URL;
  if (base === undefined || base.trim().length === 0) return url;
  try {
    const target = new URL(url);
    const override = new URL(base);
    target.protocol = override.protocol;
    target.host = override.host;
    return target.toString();
  } catch {
    return url;
  }
};

export const freeDiskBytes = (directory: string): number => {
  const stats = NodeFS.statfsSync(directory);
  return stats.bavail * stats.bsize;
};

export const freeDiskBytesForPath = (targetPath: string): number => {
  let current = targetPath;
  while (!NodeFS.existsSync(current)) {
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return freeDiskBytes(current);
};

const notEnoughSpace = (url: string, missingBytes: number) =>
  new ArtifactDownloadError({
    url,
    detail: `Not enough space: Tess needs ${(missingBytes / GIB).toFixed(1)} more GB.`,
  });

export interface DownloadArtifactOptions {
  readonly url: string;
  readonly destPath: string;
  readonly sizeBytes?: number | undefined;
  readonly sha256?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((bytesDone: number, bytesTotal: number | null) => void) | undefined;
  readonly onVerificationStart?: (() => void) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const sha256OfFile = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });

/**
 * Streams one artifact to disk through a `.partial` file that is renamed into place only after
 * size and SHA-256 verification. A partial left behind by an interrupted run is resumed with a
 * Range request; it is discarded only when verification fails. Partials are never deleted at
 * startup, so downloads survive restarts.
 */
export const downloadArtifact = (
  options: DownloadArtifactOptions,
): Effect.Effect<void, ArtifactDownloadError> =>
  Effect.tryPromise({
    try: async () => {
      const fetchImpl = options.fetchImpl ?? fetch;
      const url = resolveArtifactUrl(options.url);
      const partialPath = `${options.destPath}.partial`;
      NodeFS.mkdirSync(NodePath.dirname(options.destPath), { recursive: true, mode: 0o700 });

      let lastError: unknown;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        if (options.signal?.aborted) throw new Error("Download cancelled.");
        try {
          const existing = NodeFS.existsSync(partialPath) ? NodeFS.statSync(partialPath).size : 0;
          const total = options.sizeBytes ?? null;
          if (total !== null && existing >= total) NodeFS.rmSync(partialPath, { force: true });
          const resumeFrom =
            total === null || existing < total
              ? NodeFS.existsSync(partialPath)
                ? existing
                : 0
              : 0;

          // Disk guard: refuse to start or continue when the remainder would drop the volume
          // below the margin.
          const remaining = Math.max((total ?? 0) - resumeFrom, 0);
          const margin = setupMarginBytes(total ?? 0);
          const free = freeDiskBytes(NodePath.dirname(options.destPath));
          if (free - remaining < margin) {
            throw Object.assign(new Error(`__disk_guard__${remaining + margin - free}`), {
              diskGuard: missingBytes(remaining, margin, free),
            });
          }

          const headers: Record<string, string> = {};
          if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;
          const response = await fetchImpl(url, {
            headers,
            signal: options.signal ?? null,
          });
          if (!response.ok && response.status !== 206) {
            throw new Error(`GET ${url} failed with HTTP ${response.status}`);
          }
          const resumed = resumeFrom > 0 && response.status === 206;
          const append = resumed;
          if (resumeFrom > 0 && !resumed) NodeFS.rmSync(partialPath, { force: true });
          if (!response.body) throw new Error(`GET ${url} returned no body.`);

          const stream = NodeFS.createWriteStream(partialPath, {
            flags: append ? "a" : "w",
            mode: 0o600,
          });
          let written = append ? resumeFrom : 0;
          try {
            for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
              if (options.signal?.aborted) throw new Error("Download cancelled.");
              if (!stream.write(chunk)) {
                await new Promise<void>((resolve, reject) => {
                  const cleanup = () => {
                    stream.off("drain", onDrain);
                    stream.off("error", onError);
                  };
                  const onDrain = () => {
                    cleanup();
                    resolve();
                  };
                  const onError = (cause: Error) => {
                    cleanup();
                    reject(cause);
                  };
                  stream.once("drain", onDrain);
                  stream.once("error", onError);
                });
              }
              written += chunk.byteLength;
              options.onProgress?.(written, total);
            }
          } finally {
            await new Promise<void>((resolve) => stream.end(() => resolve()));
          }

          // Verification: size always when declared; SHA-256 when the registry pins one.
          options.onVerificationStart?.();
          const finalSize = NodeFS.statSync(partialPath).size;
          let verified = true;
          if (total !== null && finalSize !== total) verified = false;
          if (verified && options.sha256 !== undefined && options.sha256 !== null) {
            const digest = await sha256OfFile(partialPath);
            if (digest !== options.sha256) verified = false;
          }
          if (!verified) {
            NodeFS.rmSync(partialPath, { force: true });
            throw new Error(
              `Artifact verification failed for ${url} (size ${finalSize}${total !== null ? ` of ${total}` : ""}${options.sha256 ? ", sha256 mismatch" : ""}); retrying.`,
            );
          }
          NodeFS.renameSync(partialPath, options.destPath);
          return;
        } catch (cause) {
          if ((cause as { diskGuard?: number }).diskGuard !== undefined) {
            throw notEnoughSpace(url, (cause as { diskGuard: number }).diskGuard);
          }
          if (options.signal?.aborted) throw cause;
          lastError = cause;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    },
    catch: (cause) =>
      isArtifactDownloadError(cause)
        ? cause
        : new ArtifactDownloadError({
            url: options.url,
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
  });

const missingBytes = (remaining: number, margin: number, free: number): number =>
  remaining + margin - free;
