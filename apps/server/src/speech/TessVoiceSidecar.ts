// @effect-diagnostics nodeBuiltinImport:off - dedicated child handle signals only the spawned PID.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import {
  AuthTessVoiceScope,
  type EnvironmentVoiceEngineStatus,
  type TessVoiceEngineProcessStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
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
const VOICE_SESSION_LABEL = "Tess voice engine";
const VOICE_SESSION_SUBJECT = "tess-voice-sidecar";
const VOICE_SESSION_TTL = Duration.minutes(15);
const VOICE_SESSION_ROTATING = "Renewing the Tess voice session.";

type Launch = {
  readonly entrypoint: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly onLine: (line: string) => void;
  readonly ownProcessGroup: boolean;
};

type Child = {
  readonly pid: number | undefined;
  readonly exited: Effect.Effect<string>;
  readonly signal: (signal: "SIGTERM" | "SIGKILL") => void;
};

const spawnChild = ({ entrypoint, args, env, onLine, ownProcessGroup }: Launch): Child => {
  const child = NodeChildProcess.spawn(entrypoint, args, {
    cwd: NodePath.dirname(entrypoint),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    detached: ownProcessGroup,
  });
  let closed = false;
  const done = new Promise<string>((resolve) => {
    child.on("error", () => {
      if (child.pid !== undefined) return;
      closed = true;
      resolve("Could not launch the voice process.");
    });
    child.once("exit", (code, signal) => {
      closed = true;
      resolve(signal ? `Exited on ${signal}.` : `Exited with code ${code}.`);
    });
  });
  let pending = "";
  let overflow = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (closed) return;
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
      if (child.pid === undefined) return;
      if (ownProcessGroup) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      } else if (!closed) {
        child.kill(signal);
      }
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

export const loopbackVoiceUrl = (value: string | undefined) => {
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
  yield* Effect.sync(() => child.signal("SIGKILL"));
  if (stopped._tag === "None") yield* child.exited;
});

export class TessVoiceSidecar extends Context.Service<
  TessVoiceSidecar,
  {
    readonly status: Effect.Effect<EnvironmentVoiceEngineStatus>;
    readonly restart: Effect.Effect<EnvironmentVoiceEngineStatus>;
    readonly graderEndpoint: Effect.Effect<{
      readonly url: string;
      readonly token: Redacted.Redacted<string>;
    } | null>;
    readonly getEraseUrl: () => string | null;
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
  const sweepVoiceSessions = Effect.gen(function* () {
    const sessions = yield* auth.listSessions();
    yield* Effect.forEach(
      sessions.filter(
        (session) =>
          session.subject === VOICE_SESSION_SUBJECT || session.client.label === VOICE_SESSION_LABEL,
      ),
      (session) => auth.revokeSession(session.sessionId),
      { discard: true },
    );
  });
  const spawn = yield* SidecarSpawner;
  const ownProcessGroup = (yield* HostProcess.Platform) !== "win32";
  const random = yield* SecureRandom.SecureRandom;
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
  const configuredEraseUrl = loopbackVoiceUrl(Option.getOrUndefined(env.erase));
  const eraseAddress = configuredEraseUrl ? new URL(configuredEraseUrl) : null;
  const eraseUrl =
    eraseAddress?.protocol === "http:" && eraseAddress.port && eraseAddress.pathname === "/erase"
      ? eraseAddress.href
      : "http://127.0.0.1:3789/erase";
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
  const roles = ["engine", "grader"] as const;
  const makeProcess = (
    role: TessVoiceEngineProcessStatus["role"],
  ): {
    status: TessVoiceEngineProcessStatus;
    worker: Fiber.Fiber<void> | undefined;
  } => ({
    status: stopped(role),
    worker: undefined,
  });
  const processes = { engine: makeProcess("engine"), grader: makeProcess("grader") };
  let heartbeatAt: number | null = null;
  let graderEndpoint: { url: string; token: Redacted.Redacted<string> } | null = null;

  const reportMemory = () => {
    const engine = processes.engine.status;
    const grader = processes.grader.status;
    const loaded = engine.pid !== null || grader.pid !== null;
    const rssBytes = engine.rssBytes + grader.rssBytes;
    memory.reportSync("sidecar", { loaded, active: loaded, rssBytes });
    return rssBytes;
  };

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
            ...processes.engine.status,
            heartbeatAgeMs: age,
            heartbeat: age === null ? "absent" : age >= HEARTBEAT_TIMEOUT_MS ? "stale" : "live",
          },
          { ...processes.grader.status },
        ],
      };
    }),
  );

  const supervise = Effect.fn("TessVoiceSidecar.supervise")(function* (
    role: TessVoiceEngineProcessStatus["role"],
    entrypoint: string,
    url: string,
  ) {
    const process = processes[role];
    for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
      process.status = { ...process.status, state: "starting", restarts: attempt };
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 });
          const session =
            role === "engine"
              ? yield* Effect.acquireRelease(
                  auth.issueSession({
                    label: VOICE_SESSION_LABEL,
                    subject: VOICE_SESSION_SUBJECT,
                    scopes: [AuthTessVoiceScope],
                    ttl: VOICE_SESSION_TTL,
                  }),
                  ({ sessionId }) =>
                    auth
                      .revokeSession(sessionId)
                      .pipe(
                        Effect.catch(() =>
                          Effect.logWarning("Could not revoke the Tess voice session."),
                        ),
                      ),
                )
              : null;
          const evalToken =
            role === "grader"
              ? Redacted.make(Buffer.from(yield* random.randomBytes(32)).toString("base64url"))
              : null;
          const child = yield* Effect.acquireRelease(
            Effect.sync(() =>
              spawn({
                entrypoint,
                ownProcessGroup,
                args: role === "engine" ? ["run"] : ["grader"],
                env: {
                  T3_TESS_VOICE_STATE_DIR: stateDir,
                  ...(session
                    ? {
                        T3_TESS_VOICE_KERNEL_URL: url,
                        T3_TESS_VOICE_TOKEN: session.token,
                        T3_TESS_VOICE_ERASE_URL: eraseUrl,
                        T3_TESS_VOICE_EVAL_URL: evalUrl ?? undefined,
                        T3_TESS_VOICE_STT_MODE: "server",
                        T3_TESS_VOICE_TTS_MODE: "server",
                      }
                    : {}),
                  ...(evalToken ? { T3_TESS_VOICE_EVAL_TOKEN: Redacted.value(evalToken) } : {}),
                },
                onLine: (line) => {
                  if (evalToken) {
                    const prefix = "T3_TESS_VOICE_EVAL_URL=";
                    if (!line.startsWith(prefix)) return;
                    const url = loopbackVoiceUrl(line.slice(prefix.length));
                    if (!url || graderEndpoint) return;
                    graderEndpoint = { url, token: evalToken };
                    process.status = { ...process.status, state: "running" };
                    return;
                  }
                  if (
                    line === "tess-voice-engine ready" ||
                    (line === "tess-voice-engine heartbeat" && heartbeatAt !== null)
                  ) {
                    heartbeatAt = clock.currentTimeMillisUnsafe();
                    process.status = { ...process.status, state: "running" };
                  }
                  if (line.startsWith("voice erase receiver ")) {
                    const announced = loopbackVoiceUrl(line.split(/\s+/)[3]);
                    if (announced) process.status = { ...process.status, eraseUrl: announced };
                  }
                },
              }),
            ),
            stopChild,
          );
          const startedAt = yield* DateTime.now;
          if (child.pid !== undefined) {
            process.status = {
              ...process.status,
              state:
                role === "engine"
                  ? heartbeatAt === null
                    ? "starting"
                    : "running"
                  : graderEndpoint
                    ? "running"
                    : "starting",
              detail: null,
              pid: child.pid,
              startedAt: DateTime.formatIso(startedAt),
            };
          }
          if (role === "grader") {
            const waitForUrl = Effect.gen(function* () {
              yield* Effect.sleep("2 minutes");
              return graderEndpoint ? yield* Effect.never : "The grader did not announce its URL.";
            });
            return yield* Effect.raceFirst(child.exited, waitForUrl);
          }
          const startedAtMs = DateTime.toEpochMillis(startedAt);
          const watchdog = Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep("1 second");
              if (
                clock.currentTimeMillisUnsafe() - (heartbeatAt ?? startedAtMs) >=
                HEARTBEAT_TIMEOUT_MS
              ) {
                return "The voice engine heartbeat stopped.";
              }
            }
          });
          const rotation = Effect.sleep("14 minutes").pipe(Effect.as(VOICE_SESSION_ROTATING));
          return yield* Effect.raceFirst(Effect.raceFirst(child.exited, watchdog), rotation);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (role === "engine") heartbeatAt = null;
            else graderEndpoint = null;
            process.status = {
              ...process.status,
              pid: null,
              startedAt: null,
              eraseUrl: null,
              rssBytes: 0,
            };
            reportMemory();
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed("Could not start the voice process."),
        ),
      );
      if (result === VOICE_SESSION_ROTATING) {
        attempt = -1;
        continue;
      }
      process.status = {
        ...process.status,
        state: attempt === MAX_RESTARTS ? "crashed" : "starting",
        detail: result,
        exitCount: attempt + 1,
      };
      if (attempt < MAX_RESTARTS) yield* Effect.sleep(Math.min(60_000, 1000 * 2 ** attempt));
    }
  });

  const stop = Effect.fn("TessVoiceSidecar.stop")(function* (detail: string | null) {
    yield* Effect.forEach(
      roles,
      (role) => {
        const process = processes[role];
        return process.worker ? Fiber.interrupt(process.worker) : Effect.void;
      },
      { concurrency: "unbounded", discard: true },
    );
    for (const role of roles) {
      const process = processes[role];
      process.worker = undefined;
      process.status =
        detail && process.status.state !== "crashed"
          ? { ...process.status, state: "stopped", detail }
          : stopped(role);
    }
  });

  const checkMemory = Effect.fn("TessVoiceSidecar.checkMemory")(function* () {
    const running = roles
      .map((role) => processes[role])
      .filter(({ status }) => status.pid !== null);
    if (running.length === 0) return;
    const table = yield* processTable.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    if (Option.isNone(table)) {
      yield* stop("Could not measure voice process memory.");
      return;
    }
    for (const process of running) {
      if (process.status.pid === null) continue;
      const rssBytes = processTreeRss(table.value, process.status.pid);
      process.status = {
        ...process.status,
        rssBytes,
        peakRssBytes: Math.max(process.status.peakRssBytes, rssBytes),
      };
    }
    const rssBytes = reportMemory();
    if ((yield* memory.snapshot).underBudget) return;
    yield* memory.reserveBudget("sidecar", rssBytes);
    if ((yield* memory.snapshot).underBudget) return;
    overBudget = true;
    yield* stop("The voice memory budget was exceeded.");
  });

  const reconcile = Effect.fn("TessVoiceSidecar.reconcile")(function* (force: boolean) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (current._tag === "None") return;
    const runtime = current.value.tessRuntime;
    const nextOverride = overrideAllowed
      ? runtime.voiceEngineEntrypoint.trim() || overrideFromEnv || ""
      : "";
    if (!force && enabled === runtime.voiceEngineEnabled && override === nextOverride) return;
    yield* stop(null);
    overBudget = false;
    enabled = runtime.voiceEngineEnabled;
    override = nextOverride;
    const entrypoint =
      bundledEntrypoint &&
      path.isAbsolute(bundledEntrypoint) &&
      (yield* fs.exists(bundledEntrypoint).pipe(Effect.orElseSucceed(() => false)))
        ? bundledEntrypoint
        : null;
    const overrideInfo =
      override && path.isAbsolute(override)
        ? yield* fs.stat(override).pipe(Effect.option)
        : Option.none();
    const devPath = Option.isSome(overrideInfo)
      ? overrideInfo.value.type === "Directory"
        ? path.join(override, "tess.sh")
        : override
      : null;
    const devEntrypoint =
      devPath && (yield* fs.exists(devPath).pipe(Effect.orElseSucceed(() => false)))
        ? devPath
        : null;
    source = entrypoint ? "bundled" : devEntrypoint ? "override" : "missing";
    if (!enabled) return;
    const command = entrypoint ?? devEntrypoint;
    if (!command || !kernelUrl) {
      processes.engine.status = {
        ...processes.engine.status,
        state: "crashed",
        detail: command
          ? "The server has no HTTP listener."
          : "No voice engine entrypoint is available.",
      };
      return;
    }
    for (const role of roles) {
      if (role === "grader" && evalUrl) continue;
      processes[role].worker = yield* supervise(role, command, kernelUrl).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }
  });

  const watch = lock
    .withPermit(reconcile(true))
    .pipe(Effect.andThen(Stream.runForEach(changes, () => lock.withPermit(reconcile(false)))));
  yield* (activation ?? Effect.void).pipe(
    Effect.andThen(sweepVoiceSessions),
    Effect.andThen(watch),
    Effect.forkScoped,
  );
  yield* (activation ?? Effect.void).pipe(
    Effect.andThen(
      Effect.forever(Effect.sleep("1 second").pipe(Effect.andThen(lock.withPermit(checkMemory())))),
    ),
    Effect.forkScoped,
  );
  return TessVoiceSidecar.of({
    graderEndpoint: Effect.sync(() => graderEndpoint),
    getEraseUrl: () => processes.engine.status.eraseUrl,
    status,
    restart: lock.withPermit(reconcile(true)).pipe(Effect.andThen(status), Effect.uninterruptible),
  });
});

export const layer = Layer.effect(TessVoiceSidecar, make);
