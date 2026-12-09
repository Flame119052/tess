// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- tests drive the real service layer against a stub artifact host.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TtsModelStore from "../speech/TtsModelStore.ts";
import * as TessMachineSetupService from "./TessMachineSetupService.ts";

interface Stub {
  port: number;
  close: () => Promise<void>;
}

const sizeForPath = (url: string | undefined): number => {
  const path = url ?? "";
  if (path.includes("tokenizer.json")) return 711_396;
  if (path.includes("bge-small")) return 34_014_426;
  if (path.includes("ms-marco")) return 23_143_499;
  return 711_396;
};

// Streams zero-filled bodies of exactly the sizes the registry declares, with Range support,
// without allocating the full payload in memory.
const startStub = (): Promise<Stub> =>
  new Promise((resolve) => {
    const server = NodeHttp.createServer((request, response) => {
      const total = sizeForPath(request.url);
      const range = request.headers.range;
      let start = 0;
      if (typeof range === "string") {
        const match = /^bytes=(\d+)-$/.exec(range);
        if (match) start = Number(match[1]);
      }
      const length = total - start;
      response.writeHead(start > 0 ? 206 : 200, { "content-length": length });
      const chunk = Buffer.alloc(262_144);
      let sent = 0;
      const pump = () => {
        while (sent < length) {
          const size = Math.min(chunk.length, length - sent);
          sent += size;
          if (!response.write(chunk.subarray(0, size))) {
            response.once("drain", pump);
            return;
          }
        }
        response.end();
      };
      pump();
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });

// Minimal test doubles for the services simulation mode never meaningfully calls.
const settingsTest = Layer.succeed(ServerSettings.ServerSettingsService, {
  getSettings: Effect.succeed({}),
  updateSettings: () => Effect.succeed({}),
} as unknown as ServerSettings.ServerSettingsService["Service"]);
const ttsTest = Layer.succeed(TtsModelStore.TtsModelStore, {
  isReady: () => Effect.succeed(false),
  download: () => Effect.void,
} as unknown as TtsModelStore.TtsModelStore["Service"]);
const selfUpdateTest = Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, {
  update: () => Effect.void,
} as unknown as ServerSelfUpdate.ServerSelfUpdate["Service"]);

const configLayer = (baseDir: string) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    baseDir,
    stateDir: NodePath.join(baseDir, "state"),
  } as unknown as ServerConfig.ServerConfig["Service"]);

const setupLayer = <E, R>(config: Layer.Layer<ServerConfig.ServerConfig, E, R>) =>
  TessMachineSetupService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(config, settingsTest, ttsTest, selfUpdateTest, ProcessRunner.layer).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const withService = <A, E>(
  prefix: string,
  body: (
    service: TessMachineSetupService.TessMachineSetupService["Service"],
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const service = yield* TessMachineSetupService.TessMachineSetupService;
    return yield* body(service);
  }).pipe(Effect.provide(setupLayer(ServerConfig.layerTest("/tmp", { prefix }))), Effect.scoped);

/** Persisted state left behind by a server that died mid-setup: `home` was running. */
const seedInterruptedSetup = (baseDir: string) => {
  const setupDir = NodePath.join(baseDir, "state", "tess", "entity");
  NodeFS.mkdirSync(setupDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(setupDir, "machine-setup.json"),
    JSON.stringify({
      state: "setting_up",
      approved: true,
      installed: true,
      versionCompatible: true,
      homeCreated: false,
      models: [],
      ttsTiers: [],
      steps: [
        { id: "install", label: "Install or update Tess", state: "completed", detail: null },
        { id: "home", label: "Create Tess home", state: "running", detail: null },
      ],
      installPlan: [],
      detail: null,
      updatedAt: "2024-01-01T00:00:00.000Z",
    }),
  );
};

const withInterruptedService = <A, E>(
  prefix: string,
  body: (
    service: TessMachineSetupService.TessMachineSetupService["Service"],
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `${prefix}${process.pid}-`));
    seedInterruptedSetup(baseDir);
    return yield* Effect.gen(function* () {
      const service = yield* TessMachineSetupService.TessMachineSetupService;
      return yield* body(service);
    }).pipe(
      Effect.provide(setupLayer(configLayer(baseDir))),
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(baseDir, { recursive: true, force: true }))),
    );
  });

/**
 * Subscribes to the setup event stream before the job starts and stops at the job's last event,
 * so the test awaits the milestone instead of polling status.
 */
const collectJobEvents = (service: TessMachineSetupService.TessMachineSetupService["Service"]) =>
  service.events.pipe(
    Stream.takeUntil((event) => event.type === "job-completed" || event.type === "job-failed"),
    Stream.runCollect,
    Effect.map((events) => Array.from(events)),
    Effect.forkScoped,
  );

const expectCompleted = (events: ReadonlyArray<{ type: string; detail: string | null }>) => {
  const failure = events.find((event) => event.type === "job-failed");
  if (failure !== undefined) throw new Error(`setup job failed: ${failure.detail ?? "no detail"}`);
  expect(events.at(-1)?.type).toBe("job-completed");
};

describe("TessMachineSetupService background job", () => {
  let stub: Stub;

  beforeAll(async () => {
    vi.stubEnv("T3_TESS_MACHINE_SETUP_SIMULATE", "1");
    vi.stubEnv("T3_TESS_SETUP_REAL_DOWNLOADS", "1");
    stub = await startStub();
    vi.stubEnv("T3_TESS_ARTIFACT_BASE_URL", `http://127.0.0.1:${stub.port}`);
  });
  afterAll(async () => {
    await stub.close();
    vi.unstubAllEnvs();
  });

  it.effect("preflight reports fits with real hardware/disk facts and registry-derived bytes", () =>
    withService("tess-setup-pre-", (service) =>
      Effect.gen(function* () {
        const preflight = yield* service.preflight;
        expect(preflight.requiredBytes).toBeGreaterThan(50_000_000);
        expect(preflight.freeBytes).toBeGreaterThan(0);
        expect(preflight.marginBytes).toBeLessThanOrEqual(2 * 1024 * 1024 * 1024);
        expect(preflight.fits).toBe(
          preflight.freeBytes >= preflight.requiredBytes + preflight.marginBytes,
        );
        expect(["arm64", "x64"]).toContain(preflight.arch);
      }),
    ),
  );

  it.effect("preflight does not fit when the margin exceeds free disk", () =>
    withService("tess-setup-prenf-", (service) =>
      Effect.gen(function* () {
        // Node's process env, not vi.stubEnv: the sibling stubs of beforeAll must survive.
        process.env.T3_TESS_SETUP_MARGIN_BYTES = String(500 * 1024 * 1024 * 1024);
        const preflight = yield* service.preflight.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delete process.env.T3_TESS_SETUP_MARGIN_BYTES;
            }),
          ),
        );
        expect(preflight.fits).toBe(false);
      }),
    ),
  );

  it.effect("runs as a background job, emits ordered step progress, and reaches ready", () =>
    withService("tess-setup-job-", (service) =>
      Effect.gen(function* () {
        const collector = yield* collectJobEvents(service);
        yield* Effect.yieldNow;
        const started = yield* service.run({ targetVersion: "0.0.0-test", approved: true });
        // returns immediately while steps are still pending/running
        expect(started.state).toBe("setting_up");
        const events = yield* Fiber.join(collector);
        expectCompleted(events);
        expect(events[0]?.type).toBe("job-started");
        const finalStatus = yield* service.status;
        expect(finalStatus.state).toBe("ready");
        for (const step of finalStatus.steps) {
          expect(["completed", "skipped"]).toContain(step.state);
        }
        const runningIndexes = events.flatMap((event, index) =>
          event.step?.state === "running" ? [index] : [],
        );
        const completedIndexes = events.flatMap((event, index) =>
          event.step?.state === "completed" ? [index] : [],
        );
        expect(runningIndexes.length).toBeGreaterThan(0);
        expect(Math.min(...runningIndexes)).toBeLessThan(Math.max(...completedIndexes));
      }),
    ),
  );

  it.effect("keeps status readable after a simulated restart, marking interrupted steps", () =>
    withInterruptedService("tess-setup-restart-", (service) =>
      Effect.gen(function* () {
        const status = yield* service.status;
        expect(status.state).toBe("setup_failed");
        const home = status.steps.find((step) => step.id === "home");
        expect(home?.state).toBe("failed");
        expect(home?.detail).toContain("Interrupted by a restart");
        const install = status.steps.find((step) => step.id === "install");
        expect(install?.state).toBe("completed");
      }),
    ),
  );

  it.effect("resumes an interrupted step to completion through controlStep", () =>
    withInterruptedService("tess-setup-retry-", (service) =>
      Effect.gen(function* () {
        const collector = yield* collectJobEvents(service);
        yield* Effect.yieldNow;
        const before = yield* service.status;
        expect(before.steps.find((step) => step.id === "home")?.state).toBe("failed");
        yield* service.controlStep({ stepId: "home", action: "retry" });
        expectCompleted(yield* Fiber.join(collector));
        const after = yield* service.status;
        expect(after.steps.find((step) => step.id === "home")?.state).toBe("completed");
        expect(after.state).toBe("ready");
      }),
    ),
  );
});
