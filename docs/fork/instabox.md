# InstaADE + Tess: instabox sandboxes paired with this Tess

InstaADE (`/Applications/InstaADE.app`, bundle `sh.instabox.bridge`, v0.1.23)
connects instabox cloud sandboxes to a desktop agent app: it sets the app up
inside the sandbox, publishes its port, pairs it, and opens the pairing link
in the desktop app. Its source is public:
[InsForge/instaADE](https://github.com/InsForge/instaADE), MIT licensed.

## How InstaADE finds and installs "T3 Code"

From `src-tauri/src/ade/t3.rs` in that repo:

- Local detection (`locate()`): the CLI at `~/.t3/bin/t3`. Tess already keeps
  that path working (`~/.t3` symlinks to `.tess`, and Tess writes a `t3` shim
  beside its `tess` shim), so InstaADE finds Tess's CLI and reads its version
  with `t3 --version`.
- Sandbox setup (`INSTALL_TEMPLATE`): it downloads upstream T3 of exactly
  that version into `/opt/t3/<version>/`:

  ```
  https://github.com/pingdotgg/t3code/releases/download/v<version>/t3-<version>-linux-x64.tar.gz
  ```

  The download is skipped when `/opt/t3/<version>/t3` is already executable.

- It then installs a `t3-instabox` systemd service running
  `t3 serve --host 0.0.0.0 --port 3774 --base-dir ~/.t3-instabox/<machine-id> /data/workspace`
  (with a `NODE_OPTIONS` preload that rewrites the forwarded `Host` for
  DPoP), publishes port 3774, runs `t3 pair`, and opens
  `t3code://pair?pairingUrl=…` in the desktop app. Tess (Nightly) registers
  the `t3code://` scheme, so the pairing lands in Tess.

## Why it failed

Tess nightly version strings (for example
`0.1.14-nightly.20261207.1732`) are this fork's own builds; they never exist
as upstream releases. InstaADE therefore requested a version that does not
exist and the sandbox setup died:

```
Setting up T3 failed:
curl: (22) The requested URL returned error: 404
```

Requesting `v0.1.14-nightly.20261207.1732` on pingdotgg/t3code returns 404;
upstream nightlies have different build numbers. No upstream T3 is installed
on this Mac or in the sandbox — the fix below keeps it that way.

## The fix: plant this repo's Tess where InstaADE looks

`scripts/fork/instabox-setup.sh [sandbox]` automates it end to end:

1. Reads the version from the installed app's CLI (`~/.tess/bin/tess --version`).
2. Skips everything when `/opt/t3/<version>/t3` in the sandbox already
   reports that version (idempotent; this is the normal re-run after a bump).
3. Otherwise builds Tess natively inside the sandbox (Node 26.13.1, pnpm
   install, web + server build, `build-exe`, then
   `scripts/build-cli-archive.ts --platform linux --arch x64`), stamps the
   binary with `APP_VERSION=<installed version>` so it matches the desktop
   app, and installs the archive into `/opt/t3/<version>/`.
4. Probes the installed server (`/.well-known/t3/environment` must report
   the same `serverVersion`) and tells you to click once.

Then open InstaADE and click **Retry** / **Open in T3 Code** on the sandbox
card once. InstaADE skips its download, starts `t3-instabox`, publishes
3774, pairs, and opens the `t3code://` link in Tess. Re-run the script after
every Tess version bump (a new `/opt/t3/<version>/` is planted the same way;
InstaADE relinks and restarts the service itself).

Verified 2026-12-09 on sandbox `tess-1` with Tess
`0.1.14-nightly.20261207.1732`: service `t3-instabox` active, port 3774
published, a DPoP session for client `Instabox | desktop | macOS | Electron`
issued in the sandbox, and the InstaADE card showing `T3 connected`.

## Permanent upstream fix (optional, in an InstaADE fork)

The setup script is enough for this Mac. If InstaADE itself should support
Tess-like forks, the changes in InsForge/instaADE (`src-tauri/src/ade/t3.rs`)
are: let `locate()` also check `~/.tess/bin/tess`; let the sandbox install
step take an archive URL/path override (for example
`INSTAADE_T3_ARCHIVE_URL`) instead of hard-coding pingdotgg; and recognise
`Tess (Nightly).app` / bundle `codes.tess.app` alongside the upstream app.
Nothing in Tess needs to change for the current flow: the `~/.t3` path, the
`t3 --version` output, the `serve`/`pair`/`auth session issue` CLI surface,
and the `t3code://` scheme are already compatible.
