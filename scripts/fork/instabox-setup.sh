#!/bin/bash
# instabox-setup.sh — put this repo's Tess Linux server inside an instabox
# sandbox, updating either Tess's native per-user server or the InstaADE service.
#
# Why: InstaADE (InsForge/instaADE) finds the local T3 CLI at ~/.t3/bin/t3,
# reads its version, and on the sandbox downloads
#   https://github.com/pingdotgg/t3code/releases/download/v<version>/t3-<version>-linux-x64.tar.gz
# into /opt/t3/<version>/ — but only when /opt/t3/<version>/t3 is not already
# executable (ade/t3.rs INSTALL_TEMPLATE in InsForge/instaADE). Tess nightly
# versions never exist on pingdotgg, so that download 404s ("Setting up T3
# failed: curl: (22) ... 404"). Planting this fork's Tess at
# /opt/t3/<version>/ makes InstaADE skip its download and pair this Tess with
# the Tess desktop app instead. A missed plant fails closed: the upstream
# download 404s, so no upstream T3 Code is ever installed for a Tess version.
#
# Normal path (fast): download this fork's published release archive for the
# Mac's exact version — tess-<version>-linux-<arch>.tar.gz from the
# Flame119052/tess release v<version> — verify it against that release's
# SHA256SUMS inside the sandbox, and install it. The from-source build in
# plant_from_source_build runs only when no release asset can be downloaded;
# a checksum mismatch is refused outright and never falls back to a build.
#
# Usage: scripts/fork/instabox-setup.sh [sandbox-name-or-id]
#   With no argument: the account's only sandbox. To plant every running
#   sandbox, use `tess-ship instabox` on the Mac instead.
# Env: INSTABOX_BIN (~/.local/bin/instabox), TESS_CLI (~/.tess/bin/tess,
#   falling back to ~/.t3/bin/t3), TESS_VERSION (plant this version instead of
#   the CLI's), TESS_RELEASE_BASE_URL (release download base, used as
#   <base>/v<version>/<asset>; default
#   https://github.com/Flame119052/tess/releases/download),
#   INSTABOX_ARCH (x64|arm64; default: detected in the sandbox),
#   INSTABOX_SKIP_PROBE=1 (skip the standalone server probe), TESS_REPO (this
#   repo; default: repo root from this script's path), INSTABOX_SRC_REF (git
#   ref to build in the fallback; default: main when it exists, else HEAD).
#
# After it finishes, open InstaADE once and click Retry / "Open in T3 Code"
# on the sandbox card if the service is not connected yet. `tess-ship instabox`
# runs this after every Mac update; re-running by hand is always safe (an
# already-planted version is skipped).
set -euo pipefail

INSTABOX_BIN="${INSTABOX_BIN:-$HOME/.local/bin/instabox}"
REPO_DIR="${TESS_REPO:-$(cd "$(dirname "$0")/../.." && pwd)}"
TESS_CLI="${TESS_CLI:-$HOME/.tess/bin/tess}"
[ -x "$TESS_CLI" ] || TESS_CLI="$HOME/.t3/bin/t3"
die() { echo "instabox-setup: $*" >&2; exit 1; }
[ -x "$INSTABOX_BIN" ] || die "instabox CLI not found at $INSTABOX_BIN (set INSTABOX_BIN)"
command -v python3 >/dev/null || die "python3 is required on this Mac"

if [ -n "${TESS_VERSION:-}" ]; then
  VERSION="$TESS_VERSION"
  echo "instabox-setup: Tess version $VERSION (from TESS_VERSION)"
else
  [ -x "$TESS_CLI" ] || die "Tess CLI not found (looked at ~/.tess/bin/tess and ~/.t3/bin/t3)"
  VERSION="$("$TESS_CLI" --version 2>/dev/null | awk '{print $NF}' | sed 's/^v//')"
  [ -n "$VERSION" ] || die "could not read a version from $TESS_CLI --version"
  echo "instabox-setup: Tess version $VERSION (from $TESS_CLI)"
fi

json_field() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)"; }

SANDBOX="${1:-}"
if [ -z "$SANDBOX" ]; then
  SANDBOX="$("$INSTABOX_BIN" ls --json | json_field "(d[0]['name'] if len(d)==1 else '')")"
  [ -n "$SANDBOX" ] || die "pass a sandbox name/id, or run 'tess-ship instabox' to plant every running sandbox"
fi
echo "instabox-setup: sandbox $SANDBOX"
"$INSTABOX_BIN" usage || true

STATE="$("$INSTABOX_BIN" get "$SANDBOX" --json | json_field "d['state']")"
if [ "$STATE" != "running" ]; then
  echo "instabox-setup: sandbox is $STATE; resuming"
  "$INSTABOX_BIN" resume "$SANDBOX" >/dev/null
  for _ in $(seq 1 30); do
    STATE="$("$INSTABOX_BIN" get "$SANDBOX" --json | json_field "d['state']")"
    [ "$STATE" = "running" ] && break
    sleep 2
  done
  [ "$STATE" = "running" ] || die "sandbox did not reach running state (now: $STATE)"
fi

exec_box() { "$INSTABOX_BIN" exec "$SANDBOX" --timeout 30 -- "$1"; }

# SandboxConnection runs an unsupervised server as the box user. Never switch
# it to InstaADE's /opt install, re-pair it or stop a stranger on the same port.
layout="$(exec_box 'if test -d "$HOME/.local/share/tess-sandbox" && test -d "$HOME/.t3-instabox/$(cat /etc/machine-id)/userdata"; then echo native; fi')"
if [ "$layout" = native ]; then
  box_id="$("$INSTABOX_BIN" get "$SANDBOX" --json | json_field "d['id']")"
  [[ "$box_id" =~ ^(m_)?[a-z0-9-]+$ ]] || die "invalid Instabox ID"
  [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]+\.[0-9]+$ ]] || die "expected a Nightly version"
  "$INSTABOX_BIN" exec "$box_id" --timeout 600 --stdin -- python3 -I - "$VERSION" "$box_id" <<'NATIVE'
import fcntl, hashlib, json, os, re, select, signal, sqlite3, subprocess, sys, tempfile, time
from pathlib import Path

target, box = sys.argv[1:]
origin = "https://3774-" + box.removeprefix("m_") + ".instabox.tech"
workspace = Path("/data/workspace")
root = Path.home() / ".local/share/tess-sandbox"
identity = Path("/etc/machine-id").read_text().strip()
base = Path.home() / ".t3-instabox" / identity
db = base / "userdata/statev2.sqlite"
args = ["serve", "--host", "0.0.0.0", "--port", "3774", "--base-dir", str(base), str(workspace)]
os.umask(0o077)

def require(ok, reason):
    if not ok:
        print("instabox-setup: " + reason, flush=True)
        raise SystemExit(1)

def version(v):
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)-nightly\.(\d+)\.(\d+)", v)
    require(m, "unknown running version")
    return tuple(map(int, m.groups()))

def descriptor():
    result = subprocess.check_output(["curl", "--noproxy", "*", "-fsS", "--max-time", "2",
        "http://127.0.0.1:3774/.well-known/t3/environment"], stderr=subprocess.DEVNULL)
    return json.loads(result)

def listeners():
    return subprocess.check_output(["ss", "-H", "-ltnp", "sport = :3774"], text=True).strip()

def owner():
    sockets = listeners()
    ids = re.findall(r"pid=(\d+),", sockets)
    return int(ids[0]) if len(ids) == 1 and len(sockets.splitlines()) == 1 else None

def verify_owner(pid, v):
    proc = Path("/proc") / str(pid)
    exe = (proc / "exe").readlink()
    argv = (proc / "cmdline").read_bytes().split(b"\0")
    # Preserve the exact account and origin of this instance without sending its environment to the Mac.
    env = dict(os.fsdecode(kv).split("=", 1) for kv in (proc / "environ").read_bytes().split(b"\0") if b"=" in kv)
    for key in ("LISTEN_FDS","LISTEN_FDNAMES","LISTEN_PID","NODE_CHANNEL_FD","NOTIFY_SOCKET"):
        env.pop(key, None)
    expected = [os.fsencode(a) for a in [str(exe), *args, ""]]
    require(proc.stat().st_uid == os.getuid() and (proc / "cwd").readlink() == workspace
            and exe in (root/v/"tess", root/v/"t3") and argv == expected
            and env.get("T3CODE_SANDBOX_PUBLIC_ORIGIN") == origin and env.get("HOME") == str(Path.home()),
            "port owner does not match this Tess sandbox")
    return exe, env

def require_idle():
    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
        busy = conn.execute("""SELECT 1 FROM orchestration_v2_projection_runs
            WHERE status NOT IN ('completed','failed','cancelled','interrupted','rolled_back','folded')
            LIMIT 1""").fetchone()
        if busy:
            print("instabox-setup: sandbox has active work, retry when idle")
            sys.exit(75)

def install():
    arch = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
    asset = f"tess-{target}-linux-{arch}.tar.gz"
    url = f"https://github.com/Flame119052/tess/releases/download/v{target}"
    curl = ["curl", "--proto", "=https", "--proto-redir", "=https", "-fsSL"]
    with tempfile.TemporaryDirectory(dir=root) as d:
        sums = subprocess.check_output([*curl, "--max-time", "30", url + "/SHA256SUMS"], text=True)
        matches = [k[0] for line in sums.splitlines() if len(k := line.split()) == 2 and k[1].lstrip("*") == asset]
        archive = Path(d)/"archive"
        subprocess.run([*curl, "--max-time", "360", "-o", archive, url + "/" + asset], check=True)
        with archive.open("rb") as f:
            require(matches == [hashlib.file_digest(f, "sha256").hexdigest()], "archive checksum mismatch")
        unpacked = Path(d)/"unpacked"
        unpacked.mkdir()
        subprocess.run(["tar","--no-same-owner","-xzf",archive,"--strip-components=1","-C",unpacked], check=True)
        name = "tess" if (unpacked/"tess").exists() else "t3"
        exe = unpacked/name
        require(exe.is_file() and not exe.is_symlink() and os.access(exe, os.X_OK), "no executable")
        dest = root/target
        if dest.exists():
            require(not dest.is_symlink() and not (dest/name).is_symlink() and os.access(dest/name, os.X_OK) and
                    subprocess.run(["cmp", "-s", exe, dest/name]).returncode == 0,
                    "different installation already present")
        else:
            unpacked.rename(dest)
        return dest/name

def launch(exe, v):
    require(not listeners(), "port 3774 was claimed during shutdown, refusing parallel startup")
    with (base/"sandbox.log").open("ab") as log:
        proc = subprocess.Popen([exe, *args], env=original_env,
            cwd=workspace, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    deadline = time.monotonic() + 35
    while proc.poll() is None and time.monotonic() < deadline:
        try:
            current = descriptor()
            if current.get("serverVersion") == v and current.get("environmentId") == env_id and owner() == proc.pid:
                print("instabox-setup: native sandbox running " + v, flush=True)
                return True
        except (OSError, subprocess.CalledProcessError, ValueError, AttributeError):
            pass
        time.sleep(0.5)
    if proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=15)
    return False

require(re.fullmatch("[a-fA-F0-9]{32}", identity) and db.is_file(), "unrecognized data directory")
lock = (root / "setup.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
before = descriptor()
old, env_id = before["serverVersion"], before["environmentId"]
require(env_id and version(old) <= version(target), "refusing a downgrade")
pid = owner()
require(pid, "cannot confirm a single port owner")
handle = os.pidfd_open(pid)
previous, original_env = verify_owner(pid, old)
if old == target:
    print("instabox-setup: native sandbox already runs " + target)
    sys.exit(0)
require_idle()
new = install()
require(owner() == pid and verify_owner(pid, old) == (previous, original_env) and
        descriptor().get("environmentId") == env_id, "sandbox changed during download")
require_idle()
watch = select.poll()
watch.register(handle, select.POLLIN)
signal.pidfd_send_signal(handle, signal.SIGTERM)
while not (events := watch.poll(25000)):
    print("instabox-setup: still waiting for the verified server to exit", flush=True)
require(any(fd == handle and flags & (select.POLLIN | select.POLLHUP) for fd, flags in events),
        "could not confirm exit of the old server")
try:
    if launch(new, target):
        sys.exit(0)
except OSError:
    pass
require(launch(previous, old), "failed to restart either server, check sandbox.log")
require(False, "new startup failed, restored previous server")
NATIVE
  exit 0
fi

# Give /opt/t3/<version>/ both executable names, whichever the archive carried.
ensure_both_names() {
  exec_box "if [ ! -x /opt/t3/$VERSION/tess ] && [ -x /opt/t3/$VERSION/t3 ]; then sudo cp -a /opt/t3/$VERSION/t3 /opt/t3/$VERSION/tess; fi; if [ ! -x /opt/t3/$VERSION/t3 ] && [ -x /opt/t3/$VERSION/tess ]; then sudo cp -a /opt/t3/$VERSION/tess /opt/t3/$VERSION/t3; fi"
}

verify_both_names() {
  local got_t3 got_tess
  got_t3="$(exec_box "/opt/t3/$VERSION/t3 --version 2>/dev/null || true")"
  case "$got_t3" in
    *"v$VERSION"*) ;;
    *) die "installed /opt/t3/$VERSION/t3 reports '$got_t3', expected a version containing v$VERSION" ;;
  esac
  got_tess="$(exec_box "/opt/t3/$VERSION/tess --version 2>/dev/null || true")"
  case "$got_tess" in
    *"v$VERSION"*) ;;
    *) die "installed /opt/t3/$VERSION/tess reports '$got_tess', expected a version containing v$VERSION" ;;
  esac
  echo "instabox-setup: /opt/t3/$VERSION/t3 and /opt/t3/$VERSION/tess both report $VERSION"
}

# InstaADE relinks t3-instabox onto the version it sets up and starts it on
# Retry. If the service is already running here, do that relink ourselves when
# InstaADE has not (yet): update a symlinked ExecStart, or rewrite a versioned
# ExecStart path in the unit, then restart and confirm on port 3774 that the
# service now reports this version. A service that is not running is left for
# InstaADE to start. A service started through a wrapper script runs the t3 on
# PATH, so the /opt/t3 links in BIN_DIR move to this version too.
BIN_DIR="${INSTABOX_BIN_DIR:-/usr/local/bin}"
SVC_SNIPPET="if ! systemctl cat t3-instabox.service >/dev/null 2>&1; then echo \"instabox-setup: no t3-instabox service in $SANDBOX yet; InstaADE links and starts it on Retry\"; exit 0; fi; \
EXE=\$(systemctl show t3-instabox.service -p ExecStart --value 2>/dev/null | sed -n 's/.*path=\([^ ;]*\).*/\1/p' | head -n 1); \
if [ -n \"\$EXE\" ] && [ -L \"\$EXE\" ]; then sudo ln -sfn /opt/t3/$VERSION/t3 \"\$EXE\"; echo \"instabox-setup: relinked \$EXE -> /opt/t3/$VERSION/t3\"; fi; \
for L in $BIN_DIR/t3 $BIN_DIR/tess; do case \"\$(readlink \"\$L\" 2>/dev/null)\" in /opt/t3/$VERSION/*) ;; /opt/t3/*) sudo ln -sfn /opt/t3/$VERSION/\$(basename \"\$L\") \"\$L\"; echo \"instabox-setup: relinked \$L -> /opt/t3/$VERSION\";; esac; done; \
case \"\$EXE\" in \
/opt/t3/*/t3|/opt/t3/*/tess) \
case \"\$EXE\" in \
/opt/t3/$VERSION/t3|/opt/t3/$VERSION/tess) ;; \
*) UNIT=\$(systemctl show t3-instabox.service -p FragmentPath --value 2>/dev/null); if [ -n \"\$UNIT\" ] && [ -f \"\$UNIT\" ]; then sudo sed -i \"s|/opt/t3/[^/; ]*/|/opt/t3/$VERSION/|g\" \"\$UNIT\"; sudo systemctl daemon-reload; echo \"instabox-setup: pointed \$UNIT at /opt/t3/$VERSION\"; fi ;; \
esac ;; \
esac; \
if systemctl is-active --quiet t3-instabox.service; then \
CUR=\$(curl -fsS --max-time 5 http://127.0.0.1:3774/.well-known/t3/environment 2>/dev/null | grep -o '\"serverVersion\":\"[^\"]*\"' | head -n 1 || true); \
CURV=\$(printf %s \"\$CUR\" | sed 's/.*:\"//; s/\"$//'); \
if [ \"\$CURV\" = \"$VERSION\" ]; then echo \"instabox-setup: t3-instabox already runs $VERSION\"; exit 0; fi; \
echo \"instabox-setup: t3-instabox is not on $VERSION (running: \${CURV:-unknown}); restarting it onto $VERSION\"; \
sudo systemctl restart --no-block t3-instabox.service || { echo \"instabox-setup: restarting t3-instabox failed\"; exit 4; }; \
exit 3; \
fi; \
echo \"instabox-setup: t3-instabox is not running; InstaADE will start it on $VERSION when you click Retry\"; exit 0"

# instabox exec stops a command after 30s, so the restart above returns at once
# (exit 3) and the version is polled here with short separate calls.
POLL_SNIPPET="curl -fsS --max-time 5 http://127.0.0.1:3774/.well-known/t3/environment 2>/dev/null | grep -o '\"serverVersion\":\"[^\"]*\"' | head -n 1 | sed 's/.*:\"//; s/\"$//'"

check_and_restart_service() {
  local out="" rc=0 cur="" i
  out="$(exec_box "$SVC_SNIPPET")" || rc=$?
  [ -n "$out" ] && printf '%s\n' "$out"
  if [ "$rc" = 3 ]; then
    rc=4
    for i in $(seq 1 "${INSTABOX_POLL_TRIES:-20}"); do
      cur="$(exec_box "$POLL_SNIPPET" 2>/dev/null || true)"
      if [ "$cur" = "$VERSION" ]; then echo "instabox-setup: t3-instabox restarted onto $VERSION"; rc=0; break; fi
      sleep "${INSTABOX_POLL_SLEEP:-3}"
    done
  fi
  if [ "$rc" != 0 ]; then
    echo "instabox-setup: WARNING: /opt/t3/$VERSION is planted in $SANDBOX, but t3-instabox was not confirmed running on $VERSION (exit $rc). Open InstaADE and click Retry / Open in T3 Code; if it stays on the old version, restart t3-instabox in the sandbox." >&2
    return 1
  fi
  return 0
}

probe_installed_server() {
  if [ "${INSTABOX_SKIP_PROBE:-0}" = "1" ]; then
    echo "instabox-setup: standalone probe skipped (INSTABOX_SKIP_PROBE=1)"
    return 0
  fi
  echo "instabox-setup: probing the installed server on port 3775"
  exec_box "V=$VERSION; rm -rf /data/home/instabox-probe-home; mkdir -p /data/home/instabox-probe-home /data/workspace; timeout 25 /opt/t3/\$V/t3 serve --host 127.0.0.1 --port 3775 --base-dir /data/home/instabox-probe-home /data/workspace >/tmp/instabox-probe.log 2>&1 & sleep 10; curl -fsS http://127.0.0.1:3775/.well-known/t3/environment | grep -F \"\\\"serverVersion\\\":\\\"\$V\\\"\" >/dev/null; RC=\$?; exit \$RC" \
    || die "probe failed: installed server did not answer with serverVersion $VERSION (see /tmp/instabox-probe.log in sandbox)"
}

# Fallback only: build Tess from this repo inside the sandbox. Reached solely
# when the published release archive cannot be downloaded at all.
plant_from_source_build() {
  "$INSTABOX_BIN" ssh-cert "$SANDBOX" >/dev/null
  SSH_CONFIG="$(mktemp -t instabox-ssh.XXXXXX)"
  trap 'rm -f "$SSH_CONFIG" /tmp/tess-src-instabox.tar.gz /tmp/instabox-version.txt /tmp/instabox-arch.txt' EXIT
  "$INSTABOX_BIN" ssh-config "$SANDBOX" >"$SSH_CONFIG"
  SCP="scp -F $SSH_CONFIG"

  SRC_REF="${INSTABOX_SRC_REF:-}"
  if [ -z "$SRC_REF" ]; then
    if git -C "$REPO_DIR" rev-parse --verify main >/dev/null 2>&1; then SRC_REF=main; else SRC_REF=HEAD; fi
  fi
  echo "instabox-setup: building Tess from $REPO_DIR@$SRC_REF inside the sandbox (native Linux build)"
  git -C "$REPO_DIR" archive "$SRC_REF" -o /tmp/tess-src-instabox.tar.gz
  printf '%s' "$VERSION" > /tmp/instabox-version.txt
  printf '%s' "$ARCH" > /tmp/instabox-arch.txt

  cat > /tmp/instabox-inner-build.sh <<'INNER'
#!/bin/bash
set -e
echo $$ > /data/home/instabox-build.pid
export HOME=/data/home
cd /data/home
VERSION="$(cat instabox-version.txt)"
ARCH="$(cat instabox-arch.txt)"
step() { echo "=== STEP: $1 $(date +%T) ==="; }
step node26
if [ ! -x node26/bin/node ]; then
  curl -fsSL -o node.tar.xz "https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-$ARCH.tar.xz"
  tar -xJf node.tar.xz
  mv "node-v26.13.1-linux-$ARCH" node26
fi
export PATH=/data/home/node26/bin:$PATH
node --version
step extract
rm -rf tess-src
mkdir tess-src
tar -xzf tess-src-instabox.tar.gz -C tess-src
cd tess-src
step pnpm-install
npm install -g pnpm@12.14.0
pnpm install --frozen-lockfile
export PATH="$PWD/node_modules/.bin:$PATH"
step apt-patchelf
sudo apt-get update -qq && sudo apt-get install -y -qq patchelf >/dev/null || echo "apt patchelf failed (continuing)"
step resource-monitor
(cd native/resource-monitor && cargo build --release)
mkdir -p /data/home/rm
cp native/resource-monitor/target/release/t3-resource-monitor /data/home/rm/
step server-build
./node_modules/.bin/vp run --filter t3 build
step build-exe
export APP_VERSION="$VERSION"
(cd apps/server && node scripts/cli.ts build-exe)
step archive
node scripts/build-cli-archive.ts --platform linux --arch "$ARCH" --version "$VERSION" \
  --resource-monitor-dir /data/home/rm --output-dir release-cli
step done
ls -lh release-cli/
INNER

  HOSTALIAS="$(awk '/^Host /{print $2; exit}' "$SSH_CONFIG")"
  $SCP /tmp/tess-src-instabox.tar.gz /tmp/instabox-version.txt /tmp/instabox-arch.txt /tmp/instabox-inner-build.sh "$HOSTALIAS:/data/home/"
  exec_box "setsid -f bash /data/home/instabox-inner-build.sh </dev/null >>/data/home/instabox-build.log 2>&1"
  echo "instabox-setup: build running in sandbox; waiting (log: /data/home/instabox-build.log there)"
  for _ in $(seq 1 90); do
    LOG="$(exec_box 'tail -n 40 /data/home/instabox-build.log 2>/dev/null || true')"
    case "$LOG" in
      *"STEP: done"*) break ;;
    esac
    if ! exec_box "kill -0 \$(cat /data/home/instabox-build.pid 2>/dev/null) 2>/dev/null"; then
      echo "$LOG" >&2
      die "in-sandbox build stopped without finishing; see log tail above"
    fi
    sleep 10
  done
  exec_box 'grep -q "STEP: done" /data/home/instabox-build.log' || die "build did not finish within 15 minutes"

  echo "instabox-setup: installing the source-built archive into /opt/t3/$VERSION"
  exec_box "V=$VERSION; sudo install -d -m 0755 /opt/t3/\$V && sudo tar -xzf /data/home/tess-src/release-cli/t3-\$V-linux-$ARCH.tar.gz -C /opt/t3/\$V --strip-components=1 && { [ -x /opt/t3/\$V/t3 ] || sudo cp -a /opt/t3/\$V/tess /opt/t3/\$V/t3; } && { [ -x /opt/t3/\$V/tess ] || sudo cp -a /opt/t3/\$V/t3 /opt/t3/\$V/tess; }"
}

EXISTING="$(exec_box "/opt/t3/$VERSION/t3 --version 2>/dev/null || true")"
if [ "$EXISTING" = "t3 v$VERSION" ]; then
  echo "instabox-setup: /opt/t3/$VERSION/t3 already reports $EXISTING; nothing to download or build."
  ensure_both_names
  verify_both_names
  if ! check_and_restart_service; then exit 1; fi
  echo "instabox-setup: open InstaADE and click Retry / Open in T3 Code on $SANDBOX if it is not connected yet."
  exit 0
fi

# The sandbox architecture picks the release asset (x64 or arm64).
if [ -n "${INSTABOX_ARCH:-}" ]; then
  case "$INSTABOX_ARCH" in
    x64|arm64) ARCH="$INSTABOX_ARCH" ;;
    *) die "INSTABOX_ARCH must be x64 or arm64 (got '$INSTABOX_ARCH')" ;;
  esac
else
  RAW_ARCH="$(exec_box 'uname -m' | tr -d '[:space:]')"
  case "$RAW_ARCH" in
    x86_64|amd64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) die "unknown sandbox architecture '$RAW_ARCH' (uname -m); set INSTABOX_ARCH=x64 or arm64" ;;
  esac
fi
echo "instabox-setup: sandbox architecture $ARCH"

RELEASE_BASE_URL="${TESS_RELEASE_BASE_URL:-https://github.com/Flame119052/tess/releases/download}"
case "$RELEASE_BASE_URL" in
  *://*) ;;
  *) RELEASE_BASE_URL="file://$RELEASE_BASE_URL" ;;
esac
ASSET="tess-$VERSION-linux-$ARCH.tar.gz"
ASSET_URL="$RELEASE_BASE_URL/v$VERSION/$ASSET"
SUMS_URL="$RELEASE_BASE_URL/v$VERSION/SHA256SUMS"

# Exit 42: the asset (or SHA256SUMS) could not be downloaded at all.
# Exit 43: downloaded, but SHA256SUMS does not vouch for it. Refuse; no fallback.
# Exit 44: verified, but installing it in the sandbox failed.
DL_SNIPPET="D=\$(mktemp -d); \
curl -fsSL --max-time 900 -o \"\$D/$ASSET\" \"$ASSET_URL\" || { echo \"instabox-setup: could not download $ASSET_URL\"; exit 42; }; \
curl -fsSL --max-time 60 -o \"\$D/SHA256SUMS\" \"$SUMS_URL\" || { echo \"instabox-setup: could not download $SUMS_URL\"; exit 42; }; \
EXPECTED=\$(awk -v f=\"$ASSET\" '{n=\$2; sub(/^\*/,\"\",n); if (n==f) {print \$1; exit}}' \"\$D/SHA256SUMS\"); \
if [ -z \"\$EXPECTED\" ]; then echo \"instabox-setup: $ASSET is not listed in SHA256SUMS; refusing to install it\"; exit 43; fi; \
if command -v sha256sum >/dev/null 2>&1; then ACTUAL=\$(sha256sum \"\$D/$ASSET\" | awk '{print \$1}'); else ACTUAL=\$(shasum -a 256 \"\$D/$ASSET\" | awk '{print \$1}'); fi; \
if [ \"\$ACTUAL\" != \"\$EXPECTED\" ]; then echo \"instabox-setup: checksum mismatch for $ASSET (SHA256SUMS says \$EXPECTED, downloaded file hashes to \$ACTUAL); refusing to install it\"; exit 43; fi; \
echo \"instabox-setup: verified $ASSET against SHA256SUMS (\$EXPECTED)\"; \
sudo install -d -m 0755 /opt/t3/$VERSION && sudo tar -xzf \"\$D/$ASSET\" -C /opt/t3/$VERSION --strip-components=1 || { echo \"instabox-setup: installing $ASSET into /opt/t3/$VERSION failed\"; exit 44; }; \
if [ ! -x /opt/t3/$VERSION/tess ] && [ -x /opt/t3/$VERSION/t3 ]; then sudo cp -a /opt/t3/$VERSION/t3 /opt/t3/$VERSION/tess; fi; \
if [ ! -x /opt/t3/$VERSION/t3 ] && [ -x /opt/t3/$VERSION/tess ]; then sudo cp -a /opt/t3/$VERSION/tess /opt/t3/$VERSION/t3; fi; \
rm -rf \"\$D\"; echo INSTABOX_INSTALLED_RELEASE"

echo "instabox-setup: downloading $ASSET and SHA256SUMS from $RELEASE_BASE_URL/v$VERSION/"
DL_OUT=""; DL_RC=0
DL_OUT="$(exec_box "$DL_SNIPPET")" || DL_RC=$?
[ -n "$DL_OUT" ] && printf '%s\n' "$DL_OUT"
case "$DL_RC" in
  0)
    case "$DL_OUT" in
      *"INSTABOX_INSTALLED_RELEASE"*) ;;
      *) die "release install for $VERSION did not confirm success (output above)" ;;
    esac
    ;;
  42)
    echo "instabox-setup: no published release asset $ASSET could be downloaded from $RELEASE_BASE_URL/v$VERSION/; falling back to building Tess from source inside the sandbox (slow path)"
    plant_from_source_build
    ;;
  43)
    die "refusing to plant $VERSION: the downloaded release did not verify against SHA256SUMS. Nothing was installed, and the source-build fallback is not used for a failed verification."
    ;;
  *)
    die "installing the release archive for $VERSION failed in the sandbox (exit $DL_RC; output above)"
    ;;
esac

verify_both_names
if ! check_and_restart_service; then exit 1; fi
probe_installed_server

echo "instabox-setup: done. /opt/t3/$VERSION/t3 and /opt/t3/$VERSION/tess in $SANDBOX are Tess $VERSION."
echo "instabox-setup: now open InstaADE and click Retry / Open in T3 Code on $SANDBOX (once, if it is not connected yet)."
echo "instabox-setup: it will skip its download, start t3-instabox, publish 3774 and pair this Tess."
