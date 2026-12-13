import {
  type EnvironmentId,
  ExecutionEnvironmentDescriptor,
  SandboxOperationError,
  type SandboxBox,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { peerLinkMayCreate } from "./PeerTopology.ts";
import * as SandboxProvider from "./SandboxProvider.ts";

const port = "3774";
const releaseVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
const safeBoxId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const execArgs = (box: SandboxBox) => [
  "exec",
  box.boxId,
  "--timeout",
  "600",
  "--stdin",
  "--",
  "bash",
  "-s",
];

const environmentScript = String.raw`
set -euo pipefail
umask 077
version='${packageJson.version}'
identity=$(cat /etc/machine-id)
[[ "$identity" =~ ^[0-9a-fA-F]{32}$ ]]
base="$HOME/.t3-instabox/$identity"
root="$HOME/.local/share/tess-sandbox"
dir="$root/$version"
cli="$dir/tess"
if [[ ! -x "$cli" ]]; then cli="$dir/t3"; fi
descriptor() {
  curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:3774/.well-known/t3/environment 2>/dev/null
}
`;

// The sandbox receives a fixed program on stdin. Neither box names nor caller paths enter it.
const setupScript =
  environmentScript +
  String.raw`
mkdir -p "$root"
exec 9>"$root/setup.lock"
flock -w 60 9
if ! [[ -x "$cli" ]]; then
  case $(uname -m) in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) exit 1 ;;
  esac
  asset="tess-$version-linux-$arch.tar.gz"
  release="https://github.com/Flame119052/tess/releases/download/v$version"
  tmp=$(mktemp -d "$root/install.XXXXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  cd "$tmp"
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 60 -o sums "$release/SHA256SUMS"
  hash=$(awk -v f="$asset" '{name=$2; sub(/^\*/, "", name); if(name==f)print $1}' sums)
  [[ "$hash" =~ ^[a-fA-F0-9]{64}$ ]]
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 420 -o archive "$release/$asset"
  [[ $(sha256sum archive | cut -d ' ' -f 1) == "$hash" ]]
  mkdir unpacked
  tar --no-same-owner -xzf archive --strip-components=1 -C unpacked
  [[ ! -e "$dir" && ! -L "$dir" ]]
  mv -T unpacked "$dir"
  cli="$dir/tess"
  if [[ ! -x "$cli" ]]; then cli="$dir/t3"; fi
fi
[[ -x "$cli" && ! -L "$cli" ]]
cd /data/workspace
if ! descriptor >/dev/null; then
  mkdir -p "$base"
  nohup "$cli" serve --host 0.0.0.0 --port 3774 --base-dir "$base" /data/workspace 9>&- </dev/null >>"$base/sandbox.log" 2>&1 &
  server=$!
  for try in {1..60}; do
    kill -0 "$server" 2>/dev/null || exit 1
    if details=$(descriptor); then printf '%s\n' "$details"; exit 0; fi
    sleep 0.5
  done
  exit 1
fi
descriptor
`;

const pairScript =
  environmentScript +
  String.raw`
"$cli" pair --base-dir "$base" --label 'Tess sandbox' | awk '/^Token: [^[:space:]]+$/ { print $2 }'
`;

const decodeEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);
const decodePort = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);

export class SandboxConnection extends Context.Service<
  SandboxConnection,
  {
    readonly connect: (
      box: SandboxBox,
      expected?: string,
    ) => Effect.Effect<EnvironmentId, SandboxOperationError>;
  }
>()("t3/peer/SandboxConnection") {}

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = yield* PeerLinks.PeerLinks;
  const provider = yield* SandboxProvider.SandboxProvider;

  const connect = Effect.fn("SandboxConnection.connect")(function* (
    box: SandboxBox,
    expected?: string,
  ) {
    const fail = (stage: SandboxOperationError["stage"]) =>
      new SandboxOperationError({ operation: "adopt", stage });
    if (
      !releaseVersion.test(packageJson.version) ||
      !safeBoxId.test(box.boxId) ||
      box.boxId.length > 58 ||
      box.state !== "running" ||
      box.provider !== "instabox"
    ) {
      return yield* fail("state-unknown");
    }
    const manager = yield* environment.getEnvironmentId;
    if (!peerLinkMayCreate(manager, yield* links.homeEnvironments)) {
      return yield* fail("not-allowed");
    }

    const run = Effect.fn("SandboxConnection.run")(function* (
      args: ReadonlyArray<string>,
      stdin?: string,
    ) {
      const current = yield* provider.inventory.pipe(Effect.mapError(() => fail("process-failed")));
      if (current.accountId !== box.accountId) return yield* fail("account-mismatch");
      if (
        !current.boxes.some(
          (b) => b.boxId === box.boxId && b.accountId === box.accountId && b.state === "running",
        )
      ) {
        return yield* fail("not-found");
      }
      const result = yield* processes
        .run({
          operation: "SandboxConnection.run",
          command: "instabox",
          cwd: config.cwd,
          args,
          ...(stdin === undefined ? {} : { stdin }),
          timeoutMs: stdin === undefined ? 30_000 : 610_000,
          maxOutputBytes: 256 * 1024,
        })
        .pipe(Effect.mapError(() => fail("process-failed")));
      if (result.stdoutTruncated || result.exitCode !== 0) return yield* fail("invalid-output");
      return result.stdout.trim();
    });
    const mismatch = () => fail("environment-mismatch");
    const details = yield* run(execArgs(box), setupScript).pipe(
      Effect.flatMap(decodeEnvironment),
      Effect.catchTags({ SchemaError: () => Effect.fail(fail("invalid-output")) }),
    );
    const id = details.environmentId;
    if (
      id === manager ||
      details.serverVersion !== packageJson.version ||
      (expected !== undefined && id !== expected)
    ) {
      return yield* mismatch();
    }

    const url = `https://${port}-${box.boxId}.instabox.tech`;
    const existing = yield* links.get(id).pipe(Effect.mapError(mismatch));
    if (
      Option.isSome(existing) &&
      !existing.value.urls.some((item) => item === url || item === url + "/")
    ) {
      return yield* mismatch();
    }
    if (Option.isSome(existing) && (yield* Effect.isSuccess(links.resolve(id)))) return id;

    // Verify pairing is available inside this very box before publishing any port.
    const pairingCode = yield* run(execArgs(box), pairScript);
    if (!/^[^\s]{6,4096}$/.test(pairingCode)) return yield* fail("invalid-output");
    const published = yield* run(["port", "publish", box.boxId, port, "--json"]).pipe(
      Effect.flatMap(decodePort),
      Effect.catchTags({ SchemaError: () => Effect.fail(fail("invalid-output")) }),
    );
    if (published.url !== url && published.url !== url + "/") return yield* mismatch();
    const result = yield* links
      .linkUnlessLinked({
        url,
        expectedEnvironmentId: id,
        expectedLabel: box.name,
        pairingCode,
        access: "auto",
      })
      .pipe(Effect.mapError(mismatch));
    if (
      result.link.environmentId !== id ||
      !result.link.urls.some((item) => item === url || item === url + "/")
    ) {
      return yield* mismatch();
    }
    yield* links.resolve(id).pipe(Effect.mapError(mismatch));
    return id;
  });

  return SandboxConnection.of({ connect });
});

export const layer = Layer.effect(SandboxConnection, make);
