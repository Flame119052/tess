import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const decodeAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Literal(2),
      result: Schema.Struct({ state: Schema.String }),
    }),
  ),
);

export function miniMaxAccountState(line: string) {
  const message = Option.getOrUndefined(decodeAccount(line));
  switch (message?.result.state) {
    case "authenticated":
      return "authenticated";
    case "login_required":
    case "reauthentication_required":
      return "unauthenticated";
    default:
      return undefined;
  }
}

const query = [
  {
    method: "initialize",
    id: 1,
    params: {
      protocolVersion: 1,
      clientInfo: { name: "tess-status" },
      capabilities: { desktopService: { transportProtocolVersion: 2 } },
    },
  },
  { method: "initialized" },
  { method: "account/read", id: 2 },
]
  .map((message) => JSON.stringify(message) + "\n")
  .join("");

// ACP discovery lists models even when signed out. Ask the CLI for the account
// state, keeping stdin open until the reply, since EOF cancels outstanding RPCs.
export const readMiniMaxAccount = Effect.fn("MiniMaxCode.readAccount")(
  function* (command: string, cwd: string, env: NodeJS.ProcessEnv) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, ["app-server", "--stdio"], {
        cwd,
        env,
        stdin: Stream.concat(Stream.encodeText(Stream.make(query)), Stream.never),
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    let bytes = 0;
    return yield* child.stdout.pipe(
      Stream.takeWhile((chunk) => (bytes += chunk.length) <= 65536),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map(miniMaxAccountState),
      Stream.filter((state) => state !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );
  },
  Effect.scoped,
  Effect.timeout("6 seconds"),
  Effect.orElseSucceed(() => undefined),
);
