import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type PeerLink,
  type PeerLinkError,
  peerLinkFailureKind,
  SandboxOperationError,
  type SandboxBox,
} from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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

const port = 3774;
const releaseVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
// Instabox keeps m_ in its CLI identifiers but omits it from the public hostname.
const sandboxOrigin = (boxId: string) =>
  boxId.length <= 58 && /^(?:m_[a-z0-9]{26}|[a-z0-9]+(?:-[a-z0-9]+)*)$/.test(boxId)
    ? `https://${port}-${boxId.replace(/^m_/, "")}.instabox.tech`
    : undefined;
/** Whether an address is the one this box's own Tess serves: the managed link's address. */
export const isSandboxOrigin = (boxId: string, candidate: string) => {
  const url = sandboxOrigin(boxId);
  return url !== undefined && (candidate === url || candidate === url + "/");
};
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

const installScript = String.raw`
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
`;

// Only the origin derived from the validated box id enters the script, never a caller or CLI URL.
const setupScript = (origin: string) =>
  environmentScript +
  String.raw`
if details=$(descriptor); then printf '%s\n' "$details"; exit 0; fi
` +
  installScript +
  String.raw`
cd /data/workspace
if ! descriptor >/dev/null; then
  mkdir -p "$base"
  T3CODE_SANDBOX_PUBLIC_ORIGIN='${origin}' nohup "$cli" serve --host 0.0.0.0 --port 3774 --base-dir "$base" /data/workspace 9>&- </dev/null >>"$base/sandbox.log" 2>&1 &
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
  installScript +
  String.raw`
cd /data/workspace
"$cli" pair --base-dir "$base" --label 'Tess sandbox' | awk '/^Token: [^[:space:]]+$/ { print $2 }'
`;

const decodeEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);
const PublishedPort = Schema.Struct({
  machineId: Schema.String,
  port: Schema.Int,
  url: Schema.String,
});
const decodePort = Schema.decodeUnknownEffect(Schema.fromJsonString(PublishedPort));
const decodePorts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      enabled: Schema.Boolean,
      ports: Schema.NullOr(Schema.Array(PublishedPort)),
    }),
  ),
);

export interface SandboxConnectOptions {
  /** The target environment the box was known under, when reconnecting. */
  readonly expectedEnvironmentId?: string;
  /** The link `linkedAt` this sandbox record proved before, kept only on exact reuse. */
  readonly previousLinkedAt?: string;
  /** Access chosen for the link; omitted keeps Auto for older callers. */
  readonly access?: AuthMcpClientAccess;
  /** Explicit opt-in to share provider sign-ins; requires full access. */
  readonly shareProviderLogins?: boolean;
}

export class SandboxConnection extends Context.Service<
  SandboxConnection,
  {
    readonly connect: (
      box: SandboxBox,
      operation: "adopt" | "provision",
      options?: SandboxConnectOptions,
    ) => Effect.Effect<
      {
        readonly environmentId: EnvironmentId;
        /** Present only when this flow made the link, or reused the one it already proved. */
        readonly linkedAt?: DateTime.Utc;
        readonly access: AuthMcpClientAccess;
        readonly providerLoginSync: boolean;
      },
      SandboxOperationError
    >;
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
    operation: "adopt" | "provision",
    options?: SandboxConnectOptions,
  ) {
    const fail = (stage: SandboxOperationError["stage"]) =>
      new SandboxOperationError({ operation, stage });
    const access = options?.access ?? "auto";
    const shareProviderLogins = options?.shareProviderLogins === true;
    const expected = options?.expectedEnvironmentId;
    const previousLinkedAt = options?.previousLinkedAt;
    if (shareProviderLogins && access !== "full-access") {
      return yield* fail("invalid-input");
    }
    const url = sandboxOrigin(box.boxId);
    if (url === undefined || box.provider !== "instabox") {
      return yield* fail("invalid-input");
    }
    if (box.state !== "running") return yield* fail("state-unknown");
    if (!releaseVersion.test(packageJson.version)) return yield* fail("version-mismatch");
    const manager = yield* environment.getEnvironmentId;
    if (!peerLinkMayCreate(manager, yield* links.homeEnvironments)) {
      return yield* fail("not-allowed");
    }

    const run = Effect.fn("SandboxConnection.run")(function* (
      stage: "setup-failed" | "pairing-failed" | "port-failed",
      args: ReadonlyArray<string>,
      stdin?: string,
    ) {
      const current = yield* provider.inventory.pipe(Effect.mapError((error) => fail(error.stage)));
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
        .pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Sandbox command failed", { stage, tag: error._tag }),
          ),
          Effect.mapError(() => fail(stage)),
        );
      if (result.exitCode !== 0) return yield* fail(stage);
      if (result.stdoutTruncated || result.stdoutInvalidUtf8) return yield* fail("invalid-output");
      return result.stdout.trim();
    });
    const mismatch = () => fail("environment-mismatch");
    const linkFailure = (error: PeerLinkError) => {
      const kind = peerLinkFailureKind(error);
      if (kind === "unreachable") return fail("link-unreachable");
      if (kind === "code_refused") return fail("pairing-failed");
      return mismatch();
    };
    const syncFailure = (error: PeerLinkError) => {
      const kind = peerLinkFailureKind(error);
      if (kind === "unreachable") return fail("link-unreachable");
      if (error.reason === "disabled") return fail("not-allowed");
      if (error.reason === "storage") return fail("state-unavailable");
      if (kind === "code_refused" || error.reason === "expired" || error.reason === "unknown_link")
        return fail("pairing-failed");
      return mismatch();
    };
    const details = yield* run("setup-failed", execArgs(box), setupScript(url)).pipe(
      Effect.flatMap(decodeEnvironment),
      Effect.catchTags({ SchemaError: () => Effect.fail(fail("invalid-output")) }),
    );
    const id = details.environmentId;
    if (id === manager || (expected !== undefined && id !== expected)) {
      return yield* mismatch();
    }

    const sameVersion = details.serverVersion === packageJson.version;
    if (
      !sameVersion &&
      (operation !== "adopt" ||
        !releaseVersion.test(details.serverVersion) ||
        compareSemverVersions(details.serverVersion, packageJson.version) >= 0)
    )
      return yield* fail("version-mismatch");

    const matches = (candidate: string) => isSandboxOrigin(box.boxId, candidate);
    const existing = yield* links.get(id).pipe(Effect.mapError(mismatch));
    let replaceExisting = false;
    let replaceExistingOwned = false;
    if (Option.isSome(existing)) {
      if (existing.value.environmentId !== id || !existing.value.urls.some(matches)) {
        return yield* mismatch();
      }
      const live = yield* Effect.option(links.resolve(id));
      if (Option.isSome(live)) {
        if (live.value.link.environmentId !== id || !matches(live.value.url))
          return yield* mismatch();
        const liveLinkedAt = live.value.link.linkedAt;
        // Someone may have paired this address by hand: reuse alone proves nothing.
        const owned =
          previousLinkedAt !== undefined && DateTime.formatIso(liveLinkedAt) === previousLinkedAt;
        if (live.value.link.access === access) {
          const shared = live.value.link.providerLoginSync === true;
          if (shared !== shareProviderLogins) {
            yield* links
              .setProviderLoginSync(id, shareProviderLogins, liveLinkedAt)
              .pipe(Effect.mapError(syncFailure));
          }
          return {
            environmentId: id,
            ...(owned ? { linkedAt: liveLinkedAt } : {}),
            access,
            providerLoginSync: shareProviderLogins,
          };
        }
        replaceExisting = true;
        replaceExistingOwned = owned;
      }
    }
    // A compatible, verified link can survive a Nightly upgrade. New pairings require the exact build.
    if (!sameVersion) return yield* fail("version-mismatch");

    const published = yield* run("port-failed", ["port", "ls", box.boxId, "--json"]).pipe(
      Effect.flatMap(decodePorts),
      Effect.catchTags({ SchemaError: () => Effect.fail(fail("port-failed")) }),
    );
    if (!published.enabled) return yield* fail("port-failed");
    const ports = (published.ports ?? []).filter(
      (entry) => entry.port === port || matches(entry.url),
    );
    const verified = (entry: typeof PublishedPort.Type) =>
      entry.machineId === box.boxId && entry.port === port && matches(entry.url);
    if (ports.length > 1 || (ports[0] && !verified(ports[0]))) return yield* mismatch();

    // Verify pairing is available inside this very box before publishing any port.
    const pairingCode = yield* run("pairing-failed", execArgs(box), pairScript);
    if (!/^[^\s]{6,4096}$/.test(pairingCode)) return yield* fail("pairing-failed");
    if (ports.length === 0) {
      const opened = yield* run("port-failed", [
        "port",
        "publish",
        box.boxId,
        String(port),
        "--json",
      ]).pipe(
        Effect.flatMap(decodePort),
        Effect.catchTags({ SchemaError: () => Effect.fail(fail("port-failed")) }),
      );
      if (!verified(opened)) return yield* mismatch();
    }
    const linkInput = {
      url,
      expectedEnvironmentId: id,
      expectedLabel: box.name,
      pairingCode,
      access,
    };
    let linked: PeerLink;
    let owned: boolean;
    if (replaceExisting) {
      linked = yield* links.link(linkInput).pipe(Effect.mapError(linkFailure));
      owned = replaceExistingOwned;
    } else {
      const result = yield* links.linkUnlessLinked(linkInput).pipe(Effect.mapError(linkFailure));
      linked = result.link;
      if (linked.access !== access) return yield* fail("pairing-failed");
      // Renewing a manual or pre-upgrade pairing never transfers ownership to the sandbox.
      const prior = result.alreadyLinked
        ? DateTime.formatIso(result.link.linkedAt)
        : result.replacedLinkedAt;
      owned = prior === undefined ? Option.isNone(existing) : prior === previousLinkedAt;
    }
    if (linked.environmentId !== id || !linked.urls.some(matches)) {
      return yield* mismatch();
    }
    const live = yield* links.resolve(id).pipe(Effect.mapError(linkFailure));
    if (live.link.environmentId !== id || !matches(live.url)) return yield* mismatch();
    const pairedAt = DateTime.formatIso(linked.linkedAt);
    if (DateTime.formatIso(live.link.linkedAt) !== pairedAt) return yield* mismatch();
    if ((live.link.providerLoginSync === true) !== shareProviderLogins) {
      yield* links
        .setProviderLoginSync(id, shareProviderLogins, live.link.linkedAt)
        .pipe(Effect.mapError(syncFailure));
    }
    return {
      environmentId: id,
      ...(owned ? { linkedAt: live.link.linkedAt } : {}),
      access,
      providerLoginSync: shareProviderLogins,
    };
  });

  return SandboxConnection.of({ connect });
});

export const layer = Layer.effect(SandboxConnection, make);
