#!/bin/bash
# instabox-setup.sh — put this repo's Tess Linux server inside an instabox
# sandbox, at the exact path InstaADE checks before it downloads anything.
#
# Why: InstaADE (InsForge/instaADE) finds the local T3 CLI at ~/.t3/bin/t3,
# reads its version, and on the sandbox downloads
#   https://github.com/pingdotgg/t3code/releases/download/v<version>/t3-<version>-linux-x64.tar.gz
# into /opt/t3/<version>/ — but only when /opt/t3/<version>/t3 is not already
# executable (ade/t3.rs INSTALL_TEMPLATE in InsForge/instaADE). Tess nightly
# versions never exist on pingdotgg, so that download 404s ("Setting up T3
# failed: curl: (22) ... 404"). Building Tess from this repo inside the
# sandbox and installing it at /opt/t3/<version>/ makes InstaADE skip the
# download and pair this Tess with the Tess desktop app instead.
#
# Usage: scripts/fork/instabox-setup.sh [sandbox-name-or-id]
#   With no argument: the account's only sandbox.
# Env: INSTABOX_BIN (~/.local/bin/instabox), TESS_CLI (~/.tess/bin/tess,
#   falling back to ~/.t3/bin/t3), TESS_REPO (this repo; default: repo root
#   from this script's path), INSTABOX_SRC_REF (git ref to build; default:
#   main when it exists, else HEAD).
#
# After it finishes, open InstaADE once and click Retry / "Open in T3 Code"
# on the sandbox card. Re-run after every Tess version bump: the version is
# read from the installed app's CLI, and InstaADE keys /opt/t3/<version>/ by it.
set -euo pipefail

INSTABOX_BIN="${INSTABOX_BIN:-$HOME/.local/bin/instabox}"
REPO_DIR="${TESS_REPO:-$(cd "$(dirname "$0")/../.." && pwd)}"
TESS_CLI="${TESS_CLI:-$HOME/.tess/bin/tess}"
[ -x "$TESS_CLI" ] || TESS_CLI="$HOME/.t3/bin/t3"
die() { echo "instabox-setup: $*" >&2; exit 1; }
[ -x "$INSTABOX_BIN" ] || die "instabox CLI not found at $INSTABOX_BIN (set INSTABOX_BIN)"
[ -x "$TESS_CLI" ] || die "Tess CLI not found (looked at ~/.tess/bin/tess and ~/.t3/bin/t3)"
command -v python3 >/dev/null || die "python3 is required on this Mac"

VERSION="$("$TESS_CLI" --version 2>/dev/null | awk '{print $NF}' | sed 's/^v//')"
[ -n "$VERSION" ] || die "could not read a version from $TESS_CLI --version"
echo "instabox-setup: Tess version $VERSION (from $TESS_CLI)"

json_field() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)"; }

SANDBOX="${1:-}"
if [ -z "$SANDBOX" ]; then
  SANDBOX="$("$INSTABOX_BIN" ls --json | json_field "(d[0]['name'] if len(d)==1 else '')")"
  [ -n "$SANDBOX" ] || die "pass a sandbox name/id, or sign in so exactly one sandbox exists"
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

EXISTING="$(exec_box "/opt/t3/$VERSION/t3 --version 2>/dev/null || true")"
if [ "$EXISTING" = "t3 v$VERSION" ]; then
  echo "instabox-setup: /opt/t3/$VERSION/t3 already reports $EXISTING; nothing to build."
  echo "instabox-setup: open InstaADE and click Retry / Open in T3 Code on $SANDBOX if it is not connected yet."
  exit 0
fi

"$INSTABOX_BIN" ssh-cert "$SANDBOX" >/dev/null
SSH_CONFIG="$(mktemp -t instabox-ssh.XXXXXX)"
trap 'rm -f "$SSH_CONFIG" /tmp/tess-src-instabox.tar.gz' EXIT
"$INSTABOX_BIN" ssh-config "$SANDBOX" >"$SSH_CONFIG"
SSH="ssh -F $SSH_CONFIG"
SCP="scp -F $SSH_CONFIG"

SRC_REF="${INSTABOX_SRC_REF:-}"
if [ -z "$SRC_REF" ]; then
  if git -C "$REPO_DIR" rev-parse --verify main >/dev/null 2>&1; then SRC_REF=main; else SRC_REF=HEAD; fi
fi
echo "instabox-setup: building Tess from $REPO_DIR@$SRC_REF inside the sandbox (native Linux build)"
git -C "$REPO_DIR" archive "$SRC_REF" -o /tmp/tess-src-instabox.tar.gz
printf '%s' "$VERSION" > /tmp/instabox-version.txt

cat > /tmp/instabox-inner-build.sh <<'INNER'
#!/bin/bash
set -e
echo $$ > /data/home/instabox-build.pid
export HOME=/data/home
cd /data/home
VERSION="$(cat instabox-version.txt)"
step() { echo "=== STEP: $1 $(date +%T) ==="; }
step node26
if [ ! -x node26/bin/node ]; then
  curl -fsSL -o node.tar.xz "https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-x64.tar.xz"
  tar -xJf node.tar.xz
  mv node-v26.13.1-linux-x64 node26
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
node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$VERSION" \
  --resource-monitor-dir /data/home/rm --output-dir release-cli
step done
ls -lh release-cli/
INNER

HOSTALIAS="$(awk '/^Host /{print $2; exit}' "$SSH_CONFIG")"
$SCP /tmp/tess-src-instabox.tar.gz /tmp/instabox-version.txt /tmp/instabox-inner-build.sh "$HOSTALIAS:/data/home/"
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

echo "instabox-setup: installing archive into /opt/t3/$VERSION"
exec_box "V=$VERSION; sudo install -d -m 0755 /opt/t3/\$V && sudo tar -xzf /data/home/tess-src/release-cli/t3-\$V-linux-x64.tar.gz -C /opt/t3/\$V --strip-components=1 --no-same-owner && { [ -x /opt/t3/\$V/t3 ] || sudo cp -a /opt/t3/\$V/tess /opt/t3/\$V/t3; }"
GOT="$(exec_box "/opt/t3/$VERSION/t3 --version")"
[ "$GOT" = "t3 v$VERSION" ] || die "installed binary reports '$GOT', expected 't3 v$VERSION'"

echo "instabox-setup: probing the installed server on port 3775"
exec_box "V=$VERSION; rm -rf /data/home/instabox-probe-home; mkdir -p /data/home/instabox-probe-home /data/workspace; timeout 25 /opt/t3/\$V/t3 serve --host 127.0.0.1 --port 3775 --base-dir /data/home/instabox-probe-home /data/workspace >/tmp/instabox-probe.log 2>&1 & sleep 10; curl -fsS http://127.0.0.1:3775/.well-known/t3/environment | grep -F \"\\\"serverVersion\\\":\\\"\$V\\\"\" >/dev/null; RC=\$?; exit \$RC" \
  || die "probe failed: installed server did not answer with serverVersion $VERSION (see /tmp/instabox-probe.log in sandbox)"

echo "instabox-setup: done. /opt/t3/$VERSION/t3 in $SANDBOX is Tess $VERSION."
echo "instabox-setup: now open InstaADE and click Retry / Open in T3 Code on $SANDBOX (once)."
echo "instabox-setup: it will skip its download, start t3-instabox, publish 3774 and pair this Tess."
