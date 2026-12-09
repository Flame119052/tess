// @effect-diagnostics globalTimers:off nodeBuiltinImport:off processEnvInEffect:off globalFetch:off -- tests exercise the streaming downloader against a local stub server, and the recording proxy below delegates to Node's real fetch.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { computeMarginBytes, downloadArtifact } from "./ArtifactDownloader.ts";

const sha256Hex = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

interface Stub {
  server: NodeHttp.Server;
  port: number;
  close: () => Promise<void>;
}

/** A stub artifact host with correct Range support and controllable corruption/chunking. */
const startStub = (options: {
  bytes: Buffer;
  corruptFirst?: boolean;
  chunkDelayMs?: number;
  maxBytesPerResponse?: number;
}): Promise<Stub> =>
  new Promise((resolve) => {
    let corrupted = false;
    const server = NodeHttp.createServer((request, response) => {
      const send = (status: number, body: Buffer, headers: Record<string, string> = {}) => {
        response.writeHead(status, { "content-length": body.length, ...headers });
        let offset = 0;
        const timer = () => {
          if (offset >= body.length) {
            response.end();
            return;
          }
          const end = Math.min(offset + 1024, body.length);
          response.write(body.subarray(offset, end));
          offset = end;
          if (options.chunkDelayMs) setTimeout(timer, options.chunkDelayMs);
          else timer();
        };
        timer();
      };
      const range = request.headers.range;
      let start = 0;
      if (typeof range === "string") {
        const match = /^bytes=(\d+)-$/.exec(range);
        if (match) start = Number(match[1]);
      }
      let payload: Buffer = options.bytes;
      if (options.corruptFirst === true && !corrupted) {
        corrupted = true;
        payload = Buffer.concat([options.bytes, Buffer.from("corrupt")]);
      }
      if (start > 0) {
        send(206, payload.subarray(start), {
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        });
      } else {
        send(200, payload);
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });

describe("ArtifactDownloader", () => {
  const payload = Buffer.alloc(48_000, 7);
  const goodHash = sha256Hex(payload);
  let stub: Stub;
  let directory: string;

  beforeAll(async () => {
    stub = await startStub({ bytes: payload });
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "artifact-dl-"));
  });
  afterAll(async () => {
    await stub.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it.effect("downloads a fresh artifact to completion with correct size and sha256", () =>
    Effect.gen(function* () {
      const destPath = NodePath.join(directory, "fresh.bin");
      const progress: Array<[number, number | null]> = [];
      yield* downloadArtifact({
        url: `http://127.0.0.1:${stub.port}/fresh.bin`,
        destPath,
        sizeBytes: payload.length,
        sha256: goodHash,
        onProgress: (done, total) => progress.push([done, total]),
      });
      expect(NodeFS.readFileSync(destPath)).toEqual(payload);
      expect(NodeFS.existsSync(`${destPath}.partial`)).toBe(false);
      expect(progress.length).toBeGreaterThanOrEqual(1);
      expect(progress.at(-1)).toEqual([payload.length, payload.length]);
      // progress is monotonic
      for (let index = 1; index < progress.length; index += 1) {
        expect(progress[index]![0]).toBeGreaterThanOrEqual(progress[index - 1]![0]);
      }
    }),
  );

  it.effect("resumes from an existing partial with a Range request", () => {
    const destPath = NodePath.join(directory, "resume.bin");
    const split = 20_000;
    const ranges: string[] = [];
    const fetching: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      if (range !== null) ranges.push(range);
      return fetch(input, init);
    };
    return Effect.gen(function* () {
      NodeFS.writeFileSync(`${destPath}.partial`, payload.subarray(0, split));
      yield* downloadArtifact({
        url: `http://127.0.0.1:${stub.port}/resume.bin`,
        destPath,
        sizeBytes: payload.length,
        sha256: goodHash,
        fetchImpl: fetching,
      });
      expect(ranges).toContain(`bytes=${split}-`);
      expect(NodeFS.readFileSync(destPath)).toEqual(payload);
    });
  });

  it.effect("discards the partial and retries when the checksum mismatches", () =>
    Effect.gen(function* () {
      const corrupt = yield* Effect.promise(() =>
        startStub({ bytes: payload, corruptFirst: true }),
      );
      yield* Effect.gen(function* () {
        const destPath = NodePath.join(directory, "corrupt.bin");
        yield* downloadArtifact({
          url: `http://127.0.0.1:${corrupt.port}/corrupt.bin`,
          destPath,
          sizeBytes: payload.length,
          sha256: goodHash,
        });
        // First attempt was corrupted (size mismatch), the retry downloaded clean bytes.
        expect(NodeFS.readFileSync(destPath)).toEqual(payload);
      }).pipe(Effect.ensuring(Effect.promise(() => corrupt.close())));
    }),
  );

  it.effect(
    "refuses with the plain disk-guard error when free space would drop below the margin",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("T3_TESS_SETUP_MARGIN_BYTES", String(500 * 1024 * 1024 * 1024));
        const destPath = NodePath.join(directory, "guarded.bin");
        const failure = yield* downloadArtifact({
          url: `http://127.0.0.1:${stub.port}/guarded.bin`,
          destPath,
          sizeBytes: payload.length,
        }).pipe(Effect.flip);
        expect(failure.detail).toMatch(/^Not enough space: Tess needs [\d.]+ more GB\.$/);
        expect(NodeFS.existsSync(destPath)).toBe(false);
        vi.unstubAllEnvs();
      }),
  );

  it("computes the margin as the smaller of 2 GiB or 20%", () => {
    expect(computeMarginBytes(100 * 1024 * 1024)).toBe(Math.ceil(100 * 1024 * 1024 * 0.2));
    expect(computeMarginBytes(100 * 1024 * 1024 * 1024)).toBe(2 * 1024 * 1024 * 1024);
  });
});
