# InstaADE + Tess: instabox sandboxes run this Tess

InstaADE (`/Applications/InstaADE.app`, source:
[InsForge/instaADE](https://github.com/InsForge/instaADE)) connects instabox
cloud sandboxes to a desktop agent app: it sets the app up inside the sandbox,
publishes its port, pairs it, and opens the pairing link in the desktop app.
This fork needs no InstaADE changes — only a plant step on the Mac.

## Connecting from Tess

**Settings → Environments → Sandboxes** uses the signed-in Instabox CLI on the primary
machine. Creating a box and connecting it are separate choices. Setup installs the
matching Linux Nightly under `~/.local/share/tess-sandbox` in the box, checks the archive
against the release’s SHA-256 digest and starts Tess in `/data/workspace`. It publishes
port 3774 over HTTPS and pairs only with the environment that answered inside that box.
The link lets this machine send work. Creation and **Connect to Tess** choose what
agents on this computer may do in the sandbox (Full access by default) and whether to
share provider sign-ins. Sharing stays off unless you check **Share my provider logins
with this sandbox**, which requires Full access. Existing Auto links can be upgraded
in one click with **Share logins & enable delegation**.

If setup stops, use **Connect to Tess** on the existing box. Check its running server
version and port before retrying. A different environment or version at that address
blocks pairing. This path neither replaces a running server nor builds a fallback
release from source. Removing the box is a separate, confirmed provider operation.

When you remove a sandbox or retire its connection, Tess removes the link it created
for that box. If cleanup fails, Tess retries and updates the open map when it succeeds.
Links you paired by hand stay.

Older records can lack proof of which link Tess created. If a deleted sandbox still
appears on the map, open **Settings → Environments → List** on the machine that links
to it. Find the sandbox under **Linked environments**, choose **Forget** and confirm.
You can also select the link on the map and choose **Forget**. Project files, threads
and settings stay.

## Connecting through InstaADE

1. InstaADE finds the local CLI at `~/.t3/bin/t3` (Tess keeps that shim
   working) and reads its version with `t3 --version`.
2. In the sandbox, it wants T3 of exactly that version at
   `/opt/t3/<version>/`. It downloads upstream T3 there only when
   `/opt/t3/<version>/t3` is not already executable.
3. Tess versions are fork nightlies and never exist upstream. So a sandbox
   with nothing planted **fails closed**: InstaADE's download 404s
   (`Setting up T3 failed: curl: (22) ... 404`) and no upstream T3 Code is
   ever installed for a Tess version. That is the safe state, by design.
4. Planting this fork's Tess at `/opt/t3/<version>/` is the whole trick.
   InstaADE then skips its download, links and starts the `t3-instabox`
   service (`t3 serve` on port 3774), publishes 3774, runs `t3 pair`, and
   opens `t3code://pair?...` in Tess, which registers that scheme.

## Planting one sandbox

`tess-ship instabox [sandbox]` (or `scripts/fork/instabox-setup.sh [sandbox]`
directly) installs the Mac version in one sandbox.

For a linked Tess sandbox, the updater verifies the owner of port 3774 and
the downloaded release, then restarts the server under the existing account.
It checks the version and the original environment identity before reporting
success. A startup failure triggers a restart of the previous binary. Busy
sandboxes wait until the next scheduled check.

For InstaADE, the updater works as follows.

1. Reads the version from the installed Tess CLI (`~/.tess/bin/tess
   --version`, or `TESS_VERSION` when set).
2. Skips the download when `/opt/t3/<version>/t3` already reports that
   version, filling in the `tess` name beside `t3` if needed and still
   running the service check below.
3. Otherwise downloads the fork's published release archive for exactly
   that version — `tess-<version>-linux-<arch>.tar.gz` from the
   Flame119052/tess release `v<version>` — verifies it against the
   release's `SHA256SUMS` inside the sandbox, and installs it so both
   `/opt/t3/<version>/t3` and `/opt/t3/<version>/tess` report the version.
   A checksum mismatch is refused: nothing is installed and there is no
   fallback for a failed verification.
4. Only when no release asset can be downloaded at all does it fall back
   to building Tess from source inside the sandbox (slow) and installing
   that the same way. The output says when this happens.
5. Probes the installed server once (`/.well-known/t3/environment` must
   report the same `serverVersion`), then checks `t3-instabox`: if the
   service's executable does not yet point at the new version, it relinks
   or rewrites it; if the service is running on an old version, it
   restarts it and confirms on port 3774 that it now reports the new
   version. A service that is not running is left for InstaADE's Retry.

`tess-ship status` shows the last version plants were scheduled for, and
background plant runs append to `~/.tess-ship/instabox.log`.

## Keeping boxes on the latest Tess (automatic)

- **After every Mac update.** When `tess-ship` finishes installing a new
  version (the Update-button waiter, or `tess-ship recover`), it schedules
  the plant in the background for that version: every sandbox from
  `instabox ls` that runs a linked Tess server or a `t3-instabox` service gets
  updated. Other sandboxes are skipped. Scheduling is once per version (marker:
  `~/.tess-ship/instabox-planted-version`), output goes to
  `~/.tess-ship/instabox.log`, and a plant failure is only ever logged —
  it never blocks or fails the Mac update. As a safety net, the next
  `tess-ship check` (launchd, every 5 minutes) that sees the installed
  version change does the same scheduling.
- **New sandboxes.** Create the sandbox in InstaADE, run
  `tess-ship instabox <sandbox>` once on the Mac, then click
  **Retry** / **Open in T3 Code** on its InstaADE card once. After that,
  updates keep it current by themselves; re-running the command by hand
  is always safe.
- **By hand any time.** `tess-ship instabox` plants every running sandbox
  with the service, in the foreground.

Useful env knobs: `TESS_RELEASE_BASE_URL` (release download base used as
`<base>/v<version>/<asset>`; default the fork's GitHub releases),
`INSTABOX_BIN`, `TESS_SHIP_INSTABOX_SETUP`, `INSTABOX_ARCH`,
`INSTABOX_SKIP_PROBE=1`, and `TESS_SHIP_NO_INSTABOX_HOOK=1` to switch the
automatic after-update plants off.
