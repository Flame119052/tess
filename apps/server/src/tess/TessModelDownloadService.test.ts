// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- tests drive the real download service against local stub artifact hosts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { ModelRegistryEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as TessModelDownloadService from "./TessModelDownloadService.ts";

const payload = Buffer.alloc(4_096, 9);
const payloadHash = NodeCrypto.createHash("sha256").update(payload).digest("hex");

const artifactEntry = (input: {
  port: number;
  path?: string;
  sha256?: string;
}): ModelRegistryEntry => ({
  id: "download-test-model",
  role: "tts",
  offloadEligible: false,
  label: "Download test model",
  description: "Small local test artifact.",
  estimatedRssMb: 1,
  installAdapter: "http-artifacts",
  secretEnvironmentVariables: [],
  artifacts: [
    {
      id: "artifact",
      label: "Artifact",
      relativePath: "artifact.bin",
      url: `http://127.0.0.1:${input.port}${input.path ?? "/artifact.bin"}`,
      sizeBytes: payload.length,
      sha256: input.sha256 ?? payloadHash,
    },
  ],
  installSteps: [],
  requiredForEntitySetup: false,
});

interface Stub {
  port: number;
  ranges: Array<string>;
  failWrites: boolean;
  close: () => Promise<void>;
}

const startStub = (options: { interrupt?: boolean } = {}): Promise<Stub> =>
  new Promise((resolve) => {
    const ranges: Array<string> = [];
    const state = { failWrites: options.interrupt === true };
    const server = NodeHttp.createServer((request, response) => {
      const range = request.headers.range;
      let start = 0;
      if (typeof range === "string") {
        ranges.push(range);
        const match = /^bytes=(\d+)-$/.exec(range);
        if (match) start = Number(match[1]);
      }
      if (state.failWrites) {
        response.writeHead(start > 0 ? 206 : 200, { "content-length": payload.length - start });
        response.write(payload.subarray(start, Math.min(start + 512, payload.length)), () => {
          response.socket?.destroy();
        });
        return;
      }
      const body = payload.subarray(start);
      response.writeHead(start > 0 ? 206 : 200, { "content-length": body.length });
      response.end(body);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        ranges,
        get failWrites() {
          return state.failWrites;
        },
        set failWrites(value: boolean) {
          state.failWrites = value;
        },
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });

const configLayer = (baseDir: string) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    baseDir,
    stateDir: NodePath.join(baseDir, "state"),
  } as unknown as ServerConfig.ServerConfig["Service"]);

const serviceLayer = (baseDir: string, registry: ReadonlyArray<ModelRegistryEntry>) =>
  TessModelDownloadService.layerTest(registry).pipe(Layer.provide(configLayer(baseDir)));

const withService = <A, E>(
  registry: ReadonlyArray<ModelRegistryEntry>,
  body: (
    service: TessModelDownloadService.TessModelDownloadService["Service"],
    baseDir: string,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), `model-download-${process.pid}-`),
    );
    return yield* Effect.gen(function* () {
      const service = yield* TessModelDownloadService.TessModelDownloadService;
      return yield* body(service, baseDir);
    }).pipe(
      Effect.provide(serviceLayer(baseDir, registry)),
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(baseDir, { recursive: true, force: true }))),
    );
  });

const collectTerminalEvent = (
  service: TessModelDownloadService.TessModelDownloadService["Service"],
) =>
  Stream.runCollect(
    Stream.takeUntil(
      service.events,
      (event) => event.download.state === "completed" || event.download.state === "failed",
    ),
  ).pipe(
    Effect.map((events) => Array.from(events)),
    Effect.forkScoped,
  );

describe("TessModelDownloadService", () => {
  let stub: Stub;
  beforeAll(async () => {
    stub = await startStub();
  });
  afterAll(async () => {
    await stub.close();
    vi.unstubAllEnvs();
  });

  it.effect("reports preflight size, remaining bytes, disk margin, and fit", () =>
    withService([artifactEntry({ port: stub.port })], (service) =>
      Effect.gen(function* () {
        const preflight = yield* service.preflight({ modelId: "download-test-model" });
        expect(preflight.bytesTotal).toBe(payload.length);
        expect(preflight.bytesRemaining).toBe(payload.length);
        expect(preflight.marginBytes).toBe(Math.ceil(payload.length * 0.2));
        expect(preflight.freeBytes).toBeGreaterThan(0);
        expect(preflight.fits).toBe(true);
      }),
    ),
  );

  it.effect("downloads, verifies, publishes progress, and completes", () =>
    withService([artifactEntry({ port: stub.port })], (service, baseDir) =>
      Effect.gen(function* () {
        const eventsFiber = yield* collectTerminalEvent(service);
        yield* Effect.yieldNow;
        const initial = yield* service.start({ modelId: "download-test-model" });
        expect(initial.state).toBe("downloading");
        const events = yield* Fiber.join(eventsFiber);
        const states = events.map((event) => event.download.state);
        expect(states).toContain("downloading");
        expect(states.at(-1)).toBe("completed");
        expect(events.at(-1)?.download.bytesDone).toBe(payload.length);
        const installed = NodePath.join(
          baseDir,
          "state",
          "tess",
          "models",
          "download-test-model",
          "artifact.bin",
        );
        expect(NodeFS.readFileSync(installed)).toEqual(payload);
        const list = yield* service.list;
        expect(list.downloads[0]?.state).toBe("completed");
      }),
    ),
  );

  it.effect("leaves a resumable partial after interruption and retries with Range", () =>
    Effect.gen(function* () {
      const interrupted = yield* Effect.promise(() => startStub({ interrupt: true }));
      yield* withService([artifactEntry({ port: interrupted.port })], (service) =>
        Effect.gen(function* () {
          const firstEventsFiber = yield* collectTerminalEvent(service);
          yield* Effect.yieldNow;
          yield* service.start({ modelId: "download-test-model" });
          const firstEvents = yield* Fiber.join(firstEventsFiber);
          expect(firstEvents.at(-1)?.download.state).toBe("failed");
          expect(firstEvents.at(-1)?.download.detail).toContain("Retry");

          interrupted.failWrites = false;
          const retryEventsFiber = yield* collectTerminalEvent(service);
          yield* Effect.yieldNow;
          yield* service.control({ modelId: "download-test-model", action: "retry" });
          const retryEvents = yield* Fiber.join(retryEventsFiber);
          expect(retryEvents.at(-1)?.download.state).toBe("completed");
          expect(
            interrupted.ranges.some((range) => {
              const match = /^bytes=(\d+)-$/.exec(range);
              return match !== null && Number(match[1]) > 0;
            }),
          ).toBe(true);
        }),
      ).pipe(Effect.ensuring(Effect.promise(() => interrupted.close())));
    }),
  );

  it.effect("fails without installing when checksum verification never passes", () =>
    withService([artifactEntry({ port: stub.port, sha256: "0".repeat(64) })], (service, baseDir) =>
      Effect.gen(function* () {
        const eventsFiber = yield* collectTerminalEvent(service);
        yield* Effect.yieldNow;
        yield* service.start({ modelId: "download-test-model" });
        const events = yield* Fiber.join(eventsFiber);
        expect(events.at(-1)?.download.state).toBe("failed");
        expect(
          NodeFS.existsSync(
            NodePath.join(
              baseDir,
              "state",
              "tess",
              "models",
              "download-test-model",
              "artifact.bin",
            ),
          ),
        ).toBe(false);
      }),
    ),
  );

  it.effect("refuses to start when the disk margin cannot be preserved", () =>
    withService([artifactEntry({ port: stub.port })], (service) =>
      Effect.gen(function* () {
        vi.stubEnv("T3_TESS_SETUP_MARGIN_BYTES", String(500 * 1024 * 1024 * 1024));
        const failure = yield* service.start({ modelId: "download-test-model" }).pipe(Effect.flip);
        expect(failure._tag).toBe("TessModelDownloadInsufficientSpaceError");
        vi.unstubAllEnvs();
      }),
    ),
  );
});
