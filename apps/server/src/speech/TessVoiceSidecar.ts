// @effect-diagnostics nodeBuiltinImport:off - dedicated child handle signals only the spawned PID.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentVoiceEngineStatus,
  type TessVoiceEngineProcessStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NetAddress from "effect/net/NetAddress";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";

const HEARTBEAT_TIMEOUT_MS = 30_000;
const MAX_RESTARTS = 5;

type Launch = {
  readonly entrypoint: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly onLine: (line: string) => void;
};

type Child = {
  readonly pid: number | undefined;
  readonly exited: Effect.Effect<string>;
  readonly signal: (signal: "SIGTERM" | "SIGKILL") => void;
};

const spawnChild = ({ entrypoint, args, env, onLine }: Launch): Child => {
  const child = NodeChildProcess.spawn(entrypoint, args, {
    cwd: NodePath.dirname(entrypoint),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  let closed = false;
  const done = new Promise<string>((resolve) => {
    child.once("error", () => resolve("Could not launch the voice process."));
    child.once("exit", (code, signal) => {
      closed = true;
      resolve(signal ? `Exited on ${signal}.` : `Exited with code ${code}.`);
    });
  });
  let pending = "";
  let overflow = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = chunk.split("\n");
    for (const [index, line] of lines.entries()) {
      if (pending.length + line.length > 4096) overflow = true;
      if (!overflow) pending += line;
      if (index === lines.length - 1) break;
      if (!overflow) onLine(pending.trim());
      pending = "";
      overflow = false;
    }
  });
  return {
    pid: child.pid,
    exited: Effect.promise(() => done),
    signal: (signal) => {
      if (!closed && child.pid !== undefined) child.kill(signal);
    },
  };
};

export class SidecarSpawner extends Context.Reference<(input: Launch) => Child>(
  "t3/speech/SidecarSpawner",
  { defaultValue: () => spawnChild },
) {}

const processTreeRss = (table: string, root: number): number => {
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const row of table.split("\n")) {
    const [pid, parent, kb] = row.trim().split(/\s+/).map(Number);
    if (!pid || parent === undefined || kb === undefined || !Number.isFinite(kb)) continue;
    rss.set(pid, kb * 1024);
    const siblings = children.get(parent) ?? [];
    siblings.push(pid);
    children.set(parent, siblings);
  }

  const pending = [root];
  const seen = new Set<number>();
  let bytes = 0;
  for (const pid of pending) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    bytes += rss.get(pid) ?? 0;
    for (const child of children.get(pid) ?? []) pending.push(child);
  }
  return bytes;
};

const readProcessTable = ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
  spawner
    .string(
      ChildProcess.make("/bin/ps", ["-A", "-o", "pid=,ppid=,rss="], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(Effect.timeoutOption("2 seconds"), Effect.orElseSucceed(Option.none)),
);

export class SidecarProcessTable extends Context.Reference<typeof readProcessTable>(
  "t3/speech/SidecarProcessTable",
  { defaultValue: () => readProcessTable },
) {}

const loopbackVoiceUrl = (value: string | undefined) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
};

const stopped = (role: TessVoiceEngineProcessStatus["role"]): TessVoiceEngineProcessStatus => ({
  role,
  state: "stopped",
  detail: null,
  pid: null,
  startedAt: null,
  restarts: 0,
  exitCount: 0,
  rssBytes: 0,
  peakRssBytes: 0,
  heartbeat: "absent",
  heartbeatAgeMs: null,
  eraseUrl: null,
});

const stopChild = Effect.fn("TessVoiceSidecar.stopChild")(function* (child: Child) {
  yield* Effect.sync(() => child.signal("SIGTERM"));
  const stopped = yield* child.exited.pipe(Effect.timeoutOption("2 seconds"));
  if (stopped._tag === "None") {
    yield* Effect.sync(() => child.signal("SIGKILL"));
    yield* child.exited;
  }
});

export class TessVoiceSidecar extends Context.Service<
  TessVoiceSidecar,
  {
    readonly status: Effect.Effect<EnvironmentVoiceEngineStatus>;
    readonly restart: Effect.Effect<EnvironmentVoiceEngineStatus>;
  }
>()("t3/speech/TessVoiceSidecar") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* HttpServer.HttpServer;
  const activation = yield* ServerActivation;
  const spawn = yield* SidecarSpawner;
  const processTable = yield* SidecarProcessTable;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const changes = yield* settings.subscribeChanges;
  const overrideAllowed = config.devUrl !== undefined;
  const stateDir = path.join(config.stateDir, "voice");
  const env = yield* Config.all({
    erase: Config.option(Config.String("T3_TESS_VOICE_ERASE_URL")),
    eval: Config.option(Config.String("T3_TESS_VOICE_EVAL_URL")),
    bundled: Config.option(Config.String("T3_TESS_VOICE_BUNDLED_ENTRYPOINT")),
    override: Config.option(Config.String("T3_TESS_VOICE_ENTRYPOINT")),
  }).pipe(Effect.orDie);
  const eraseUrl =
    loopbackVoiceUrl(Option.getOrUndefined(env.erase)) ?? "http://127.0.0.1:3789/erase";
  const evalUrl = loopbackVoiceUrl(Option.getOrUndefined(env.eval));
  const bundledEntrypoint = Option.getOrUndefined(env.bundled);
  const overrideFromEnv = Option.getOrUndefined(env.override)?.trim() ?? "";
  const address = server.address;
  let kernelUrl: string | null = null;
  if (NetAddress.isInetAddress(address)) {
    const listenerUrl = yield* Effect.fromResult(NetAddress.toUrl(address)).pipe(Effect.option);
    kernelUrl =
      listenerUrl._tag === "Some"
        ? loopbackVoiceUrl(
            NetAddress.isUnspecified(address.address)
              ? `http://127.0.0.1:${address.port}`
              : listenerUrl.value.origin,
          )
        : null;
  }

  let enabled = false;
  let override = "";
  let source: EnvironmentVoiceEngineStatus["source"] = "missing";
  let overBudget = false;
  let engine = stopped("engine");
  let heartbeatAt: number | null = null;
  let worker: Fiber.Fiber<void> | undefined;

  const status = memory.snapshot.pipe(
    Effect.map((telemetry): EnvironmentVoiceEngineStatus => {
      const age = heartbeatAt === null ? null : clock.currentTimeMillisUnsafe() - heartbeatAt;
      return {
        enabled,
        source,
        budgetBytes: telemetry.budgetBytes,
        overrideAllowed,
        sidecarRssBytes: telemetry.sidecarRssBytes,
        overBudget,
        processes: [
          {
            ...engine,
            heartbeatAgeMs: age,
            heartbeat: age === null ? "absent" : age >= HEARTBEAT_TIMEOUT_MS ? "stale" : "live",
          },
          stopped("grader"),
        ],
      };
    }),
  );

  const supervise = Effect.fn("TessVoiceSidecar.supervise")(function* (
    entrypoint: string,
    url: string,
  ) {
    for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
      engine = Object.assign({}, engine, { state: "starting" as const, restarts: attempt });
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 });
          const session = yield* Effect.acquireRelease(
            auth.issueSession({
              label: "Tess voice engine",
              scopes: [AuthOrchestrationOperateScope],
            }),
            ({ sessionId }) =>
              auth
                .revokeSession(sessionId)
                .pipe(
                  Effect.catch(() => Effect.logWarning("Could not revoke the Tess voice session.")),
                ),
          );
          const child = yield* Effect.acquireRelease(
            Effect.sync(() =>
              spawn({
                entrypoint,
                args: ["run"],
                env: {
                  T3_TESS_VOICE_KERNEL_URL: url,
                  T3_TESS_VOICE_TOKEN: session.token,
                  T3_TESS_VOICE_ERASE_URL: eraseUrl,
                  T3_TESS_VOICE_STATE_DIR: stateDir,
                  T3_TESS_VOICE_EVAL_URL: evalUrl ?? undefined,
                  T3_TESS_VOICE_STT_MODE: "server",
                  T3_TESS_VOICE_TTS_MODE: "server",
                },
                onLine: (line) => {
                  if (
                    line === "tess-voice-engine ready" ||
                    line === "tess-voice-engine heartbeat"
                  ) {
                    heartbeatAt = clock.currentTimeMillisUnsafe();
                  }
                  if (line.startsWith("voice erase receiver ")) {
                    const announced = loopbackVoiceUrl(line.split(/\s+/)[3]);
                    if (announced) engine = { ...engine, eraseUrl: announced };
                  }
                },
              }),
            ),
            stopChild,
          );
          if (child.pid !== undefined) {
            engine = {
              ...engine,
              state: "running",
              detail: null,
              pid: child.pid,
              startedAt: DateTime.formatIso(yield* DateTime.now),
            };
          }
          const monitor = Effect.gen(function* () {
            const pid = child.pid;
            if (pid === undefined) return yield* Effect.never;
            while (true) {
              yield* Effect.sleep("1 second");
              if (
                heartbeatAt !== null &&
                clock.currentTimeMillisUnsafe() - heartbeatAt >= HEARTBEAT_TIMEOUT_MS
              )
                return "The voice engine heartbeat stopped.";
              const table = yield* processTable.pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
              if (Option.isNone(table)) return "Could not measure voice process memory.";
              const rssBytes = processTreeRss(table.value, pid);
              engine = {
                ...engine,
                rssBytes,
                peakRssBytes: Math.max(engine.peakRssBytes, rssBytes),
              };
              yield* memory.report("sidecar", { loaded: true, active: true, rssBytes });
              if (!(yield* memory.snapshot).underBudget) {
                yield* memory.reserveBudget("sidecar", rssBytes);
                if (!(yield* memory.snapshot).underBudget) {
                  overBudget = true;
                  return "The voice memory budget was exceeded.";
                }
              }
            }
          });
          return yield* Effect.raceFirst(child.exited, monitor);
        }),
      ).pipe(
        Effect.ensuring(memory.report("sidecar", { loaded: false, rssBytes: 0 })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed("Could not start the voice process."),
        ),
      );
      heartbeatAt = null;
      engine = {
        ...engine,
        state: overBudget ? "stopped" : attempt === MAX_RESTARTS ? "crashed" : "starting",
        detail: result,
        pid: null,
        startedAt: null,
        eraseUrl: null,
        rssBytes: 0,
        exitCount: overBudget ? attempt : attempt + 1,
      };
      if (overBudget) return;
      if (attempt < MAX_RESTARTS) {
        yield* Effect.sleep(Math.min(60_000, 1000 * 2 ** attempt));
      }
    }
  });

  const reconcile = Effect.fn("TessVoiceSidecar.reconcile")(function* (force: boolean) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (current._tag === "None") return;
    const runtime = current.value.tessRuntime;
    const nextOverride = overrideAllowed
      ? runtime.voiceEngineEntrypoint.trim() || overrideFromEnv || ""
      : "";
    if (!force && enabled === runtime.voiceEngineEnabled && override === nextOverride) return;
    if (worker) yield* Fiber.interrupt(worker);
    worker = undefined;
    heartbeatAt = null;
    overBudget = false;
    engine = stopped("engine");
    enabled = runtime.voiceEngineEnabled;
    override = nextOverride;
    const entrypoint =
      bundledEntrypoint &&
      path.isAbsolute(bundledEntrypoint) &&
      (yield* fs.exists(bundledEntrypoint).pipe(Effect.orElseSucceed(() => false)))
        ? bundledEntrypoint
        : null;
    const devPath =
      override && path.isAbsolute(override)
        ? override.endsWith("/tess.sh")
          ? override
          : path.join(override, "tess.sh")
        : null;
    const devEntrypoint =
      devPath && (yield* fs.exists(devPath).pipe(Effect.orElseSucceed(() => false)))
        ? devPath
        : null;
    source = entrypoint ? "bundled" : devEntrypoint ? "override" : "missing";
    if (!enabled) return;
    const command = entrypoint ?? devEntrypoint;
    if (!command || !kernelUrl) {
      engine = {
        ...engine,
        state: "crashed",
        detail: command
          ? "The server has no HTTP listener."
          : "No voice engine entrypoint is available.",
      };
      return;
    }
    worker = yield* supervise(command, kernelUrl).pipe(
      Effect.interruptible,
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const watch = lock
    .withPermit(reconcile(true))
    .pipe(Effect.andThen(Stream.runForEach(changes, () => lock.withPermit(reconcile(false)))));
  yield* (activation ?? Effect.void).pipe(Effect.andThen(watch), Effect.forkScoped);
  return TessVoiceSidecar.of({
    status,
    restart: lock.withPermit(reconcile(true)).pipe(Effect.andThen(status), Effect.uninterruptible),
  });
});

export const layer = Layer.effect(TessVoiceSidecar, make);
