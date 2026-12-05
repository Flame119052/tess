import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Where the desktop's removed T3 Connect sign-in kept its account cache. */
const CLERK_DIRECTORY = "clerk";
const RELAY_CLIENT_DIRECTORY = "relay-clients";
const RELAY_CLIENT_FILE = /^\d+\.json$/;
const STOP_POLL_INTERVAL = "50 millis";
const STOP_POLL_ATTEMPTS = 40;

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int,
  startTime: Schema.String,
  command: Schema.optional(Schema.String),
});
type ProcessIdentity = typeof ProcessIdentity.Type;

const RelayClientEntry = Schema.Struct({
  version: Schema.Literal(1),
  client: ProcessIdentity,
  owner: ProcessIdentity,
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(RelayClientEntry));

interface ObservedProcess {
  readonly startTime: string;
  readonly command: string;
  readonly zombie: boolean;
}

const DARWIN_PS_LINE = /^\s*(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/;

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {}
};

/**
 * T3 Connect is gone from this fork, so its account cache is dead weight, and a stale one can
 * still describe an account that no longer exists.
 */
export const removeConnectState = Effect.fn("connect.remove_state")(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clerkDirectory = path.join(stateDir, CLERK_DIRECTORY);
  yield* fileSystem.remove(clerkDirectory, { recursive: true, force: true }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not remove the T3 Connect account cache", {
        path: clerkDirectory,
        cause,
      }),
    ),
  );
});

/** Stops cloudflared processes recorded by a server that exited before stopping them. */
export const stopOrphanedRelayClients = Effect.fn("connect.stop_orphaned_relay_clients")(
  function* (stateDir: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux" && platform !== "darwin") return;
    const directory = path.join(stateDir, RELAY_CLIENT_DIRECTORY);

    const observeLinux = Effect.fnUntraced(function* (pid: number) {
      const stat = yield* fileSystem.readFileString(`/proc/${pid}/stat`);
      const fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      const startTime = fields[19];
      if (startTime === undefined) return undefined;
      const cmdline = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`);
      return {
        startTime,
        command: cmdline.replace(/\0$/, "").replaceAll("\0", " "),
        zombie: fields[0] === "Z",
      } satisfies ObservedProcess;
    });

    const observeDarwin = (pid: number) =>
      spawner
        .string(
          ChildProcess.make(
            "/bin/ps",
            ["-ww", "-o", "pid=,stat=,lstart=,args=", "-p", String(pid)],
            {
              env: { LC_ALL: "C", TZ: "UTC" },
              extendEnv: true,
              stdin: "ignore",
              stderr: "ignore",
            },
          ),
        )
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.map((output) => {
            for (const line of output.split("\n")) {
              const match = DARWIN_PS_LINE.exec(line);
              if (match === null || Number(match[1]) !== pid) continue;
              return {
                zombie: match[2]!.startsWith("Z"),
                startTime: match[3]!,
                command: match[4]!.trimEnd(),
              } satisfies ObservedProcess;
            }
            return undefined;
          }),
        );

    const observe = (pid: number): Effect.Effect<ObservedProcess | undefined> => {
      if (platform === "linux")
        return observeLinux(pid).pipe(Effect.orElseSucceed(() => undefined));
      return observeDarwin(pid).pipe(Effect.orElseSucceed(() => undefined));
    };

    const compare = (identity: ProcessIdentity) =>
      observe(identity.pid).pipe(
        Effect.map((observed): "same" | "gone" | "unknown" => {
          if (observed === undefined) return processExists(identity.pid) ? "unknown" : "gone";
          return !observed.zombie &&
            observed.startTime === identity.startTime &&
            (identity.command === undefined || observed.command === identity.command)
            ? "same"
            : "gone";
        }),
      );

    const stopOrphan = Effect.fnUntraced(function* (client: ProcessIdentity) {
      let state = yield* compare(client);
      if (state !== "same") return state === "gone";
      yield* Effect.logInfo("Stopping a relay client left by a previous T3 Code server", {
        pid: client.pid,
      });
      for (const name of ["SIGTERM", "SIGKILL"] as const) {
        signal(client.pid, name);
        for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS && state === "same"; attempt++) {
          yield* Effect.sleep(STOP_POLL_INTERVAL);
          state = yield* compare(client);
        }
        if (state !== "same") break;
      }
      return state === "gone";
    });

    const reapEntry = Effect.fnUntraced(function* (entryPath: string) {
      const entry = decodeEntry(yield* fileSystem.readFileString(entryPath));
      if (Option.isSome(entry)) {
        if ((yield* compare(entry.value.owner)) !== "gone") return;
        if (!(yield* stopOrphan(entry.value.client))) return;
      }
      yield* fileSystem.remove(entryPath, { force: true });
    });

    const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      names.filter((name) => RELAY_CLIENT_FILE.test(name)),
      (name) =>
        reapEntry(path.join(directory, name)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean up a recorded relay client", {
              entryPath: path.join(directory, name),
              cause,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  },
);
