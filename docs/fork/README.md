# Krish's fork: from "fix this" to the fix running in his app

Read this before changing anything in this repo. It overrides nothing in `AGENTS.md`; it adds how a change reaches
Krish.

## The one rule

**A ticket is done when the fix is in the app Krish uses, not when it is on a branch.**

Use **Tess (Nightly)** for day-to-day work. It lives in `/Applications` on the iMac and stores the
working threads in `~/.t3/userdata`. GitHub builds it: every fork release publishes an arm64 Mac app,
and the Mac stages it so you can apply it from Nightly’s Update button.

When Krish tells you about a problem, that is permission to fix it and ship it to his iMac. Do not ask whether to
merge, open a PR or ship. Ask first only for:

- pushing anything to GitHub yourself (the fork is public). `tess-ship merge` and `tess-ship release` push `main` and
  start the build; nothing else goes up, and `tess/local-voice-pipeline` never does
- changing omarchy or paperclip-vps by hand (they update themselves, below)
- deleting data, `sudo`, or touching his real threads (`~/.t3/userdata`)
- a problem too big for one change: ship the first slice, then ask about the rest

## The path

1. **Your own checkout, made from local `main`.** Never edit `~/Developer/t3code`: other agents commit there. `tess-ship` itself reads and writes only that repo's `main` ref, never its files.
   - If T3 already put you in a worktree, check it is on `main`: `git merge-base --is-ancestor main HEAD`, or rebase it
     onto `main`.
   - Otherwise make one on a disk that is not DellSSD:
     `git -C ~/Developer/t3code worktree add ~/.tess/worktrees/manual/<slug> -b fix/<slug> main`
     Tess-created worktrees already default to the local worktrees directory
     (`worktreesDirectory` is unset). Never point `worktreesDirectory` or a manual worktree
     at `/Volumes/DellSSD`: the sparsebundle is being retired (see
     [dellssd-migration.md](dellssd-migration.md)).
   - Check free space first (`df -h ~`). The internal disk is tight and omarchy (the Dell
     itself, over `ssh omarchy`) had only about 9.5 GiB free when this was written, so a big
     worktree belongs on the worker that runs it, via the parent's dispatch, not on DellSSD.
     The build happens on GitHub.
2. **Install.** Run `vp i`. If `.t3/setup-running` names a live process, wait for it instead.
3. **Reproduce it first.** Get a failing test, a log line or a screenshot of the bug. If you can't reproduce it, say so
   and say what you found.
4. **Fix it with the smallest change.** One problem per ticket.
5. **Check it** (see `AGENTS.md` → Verifying):
   - targeted `vp test run <files>`
   - `vp run typecheck`
   - `vp run check:changed`
   - for anything a user sees, one pass in a real client with the `test-t3-app` skill
6. **Get a review.** Ask an agent from a different provider than yours (`delegate_task`) to review the diff, and fix
   what is real.
7. **Commit on your branch.** For a visible feature, include a short instruction in the
   [Nightly highlights](#nightly-highlights). Keep the commit title specific to the change.
8. **Ship it.** `tess-ship merge fix/<slug>`. It lands the branch on `main` as one merge commit, installs the tooling,
   pushes `main`, and asks GitHub to build it.
   - If it refuses, it says why. A branch that does not contain `main` needs `git rebase main` first; a conflicting
     `origin/main` becomes its own ticket.
   - GitHub builds and publishes in about 15 minutes. The Mac notices on its own: a launchd check runs
     `tess-ship check` every 5 minutes, which downloads the release, checks its SHA-256 and its signature, and stages it.
   - Never run `tess-ship` from inside `~/Developer/t3code`, and never edit `/Volumes/DellSSD/t3code/ship` by hand.
9. **Confirm it built.** `gh run list -R Flame119052/tess --workflow fork-release.yml -L 1` until it finishes, then
   `tess-ship status` must show the new version as staged (or installed). If the run failed, read
   `gh run view <id> --log-failed`, fix it on a new branch and ship again: a failed release reached nobody.
10. **Tell Krish:**

- what was wrong
- what changed
- the proof
- Click Update in Nightly, then confirm the restart. Nightly reopens on the new version. If the install fails,
  the updater reports it and keeps the previous app available.

You run inside that app, so never quit or kill it yourself.

11. **Clean up.** Remove your worktree (`git worktree remove`). Keep the branch.

## Shipping rules

Every agent that ships follows these. `tess-ship` enforces the ones it can; the rest are on you.

Use one commit per change. Write a conventional title in plain language, such as
`fix(web): the chat keeps your draft when a connection drops`. Use `(fork)` for fork-only
tooling and the product area for user-facing work. Keep build details in the commit body.

### Nightly highlights

Hover over **Update** in Nightly or focus it with Tab. The release page and the update card
share two sections. **T3 upstream updates** covers work from the public T3 Code project,
including changes adapted to work in Tess. **Tess updates** covers features and fixes built
for this fork. Only sections with notes appear. **View release on GitHub** opens the full
release, including the feature guide when present and a link to the complete comparison.

For new features, add a uniquely named `docs/fork/releases/YYYY-MM-DD-topic.md` file to the
commit. Use lowercase letters, numbers and hyphens. See the [example](releases/2026-12-12.md).
Write just the relevant section or both. Put the most important changes first.

```md
## T3 upstream updates

- **Thread groups** Open Settings → Labs and turn on Thread groups for each machine.

## Tess updates

- **Reasoning effort** Click the bars next to the model. Choose Persistent when available.

## How to use the new controls

Describe any setup, supported clients, provider requirements and how to undo the change here.
```

Give each highlight one line with a short bold name and a complete sentence. Keep it under
200 characters. Say what changed, where to find it and whether it needs switching on. Leave out
technical names, build steps, issue numbers, links and private details. Put longer instructions
after the highlights under another level-two heading. Keep past files as guides. Only newly
added guides are announced, so editing an old guide does not repeat its notes.

The generator reads the exact release commit and compares it with the previous reachable
Nightly tag. Written highlights take priority within their section. For an unwritten section
it uses short, user-visible changes from files present in the final difference, grouped by
topic, with new features ahead of fixes. It skips internal work, tests, duplicates and features
excluded from Tess. It shows at most eight highlights.

The daily run marks its merge with `T3-Upstream: <full upstream commit>`. When recovering
manually, keep that line in the merge message with a blank line before it. It must match the
second parent. For changes adapted outside a merge, write a **T3 upstream updates** section.
Check both sections locally after committing with the command below. Use the version being
prepared in place of the example.

```sh
node scripts/write-fork-release-notes.ts --version 0.1.14-nightly.20261212.1600 --commit HEAD --output /tmp/tess-nightly-notes.md
```

**Before `tess-ship merge`**

- The branch contains local `main` (`git rebase main`), and your checks passed after the rebase.
- A different-provider review is done and real findings are fixed.
- One problem per ship. Never ship `tess/local-voice-pipeline` or someone else's branch.

**Never**

- Build the app on the iMac or DellSSD, or copy an app into `/Applications` yourself. Only `tess-ship` installs.
- Quit, kill or restart Nightly. Krish quits it, or uses the Update button.
- Disable, delete or rename the `Fork Release` workflow, or push to GitHub other than through `tess-ship`.
- Edit `fork-release.yml`, `release-desktop.yml` or `scripts/fork/tess-ship` as a side effect of another fix. Changing
  how shipping works is its own ticket, and its tests (`scripts/fork/test-mac-install`,
  `scripts/fork/test-mac-update`, `scripts/fork/tess-ship.test.zsh`) must pass.
- Run `tess-ship hold`, `rollback` or `setup` unless that is the task. If you `hold`, say so and `resume` when done.
- Touch `~/.t3/userdata`, `~/.tess-ship`, or the launchd agent by hand.

**When you report**

- What was wrong, what changed, the proof, the version that carries it (`tess-ship status`), and: "Click Update in
  Nightly and confirm the restart."

## `tess-ship`

| Command                     | What it does                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `tess-ship merge <branch>`  | Land a finished branch on `main` as one merge commit, push it, start the GitHub build                                                |
| `tess-ship sync`            | Merge Theo's latest (`origin/main`) into `main`. A conflict becomes its own ticket.                                                  |
| `tess-ship release`         | Push `main` as it is and start the build                                                                                             |
| `tess-ship release --retry` | Ask GitHub again for the last version, if it never published                                                                         |
| `tess-ship check`           | Download, verify and stage a newer release (launchd runs this every 5 minutes)                                                       |
| `tess-ship status`          | What the app runs, what is staged, what is on `main` but not in the app yet                                                          |
| `tess-ship recover`         | Finish recording an interrupted install after Nightly starts healthy                                                                 |
| `tess-ship rollback`        | Restore the previous app with Nightly closed                                                                                         |
| `tess-ship hold`            | Stop checking for and installing updates                                                                                             |
| `tess-ship resume`          | Allow them again, and forget a version that kept failing its launch check                                                            |
| `tess-ship setup`           | Install the Mac update checker. Use `--daily-sync` on the iMac that also starts the daily upstream sync.                             |
| `tess-ship instabox [box]`  | Plant the installed Tess in instabox sandbox(es) now; also runs in the background after each update (see [instabox.md](instabox.md)) |

The installer copies and verifies the entire app on the internal disk before swapping it into
`/Applications` in one operation. If a shutdown interrupts the copy, the previous app is still
installed. If a shutdown follows the swap, open Nightly and run `tess-ship recover` after it starts.
If Nightly cannot open, quit it if necessary and run `tess-ship rollback` from Terminal. A failed
update keeps the pre-update database backup. Rollback swaps the app bundles and leaves the live
database in place. Disposable fixture tests exercise a healthy upgrade and a deliberate failed-start rollback, check
that drafts, account references, local overrides and pending work files are untouched, and verify the failed app plus
its pre-update database backup are archived. See `~/.tess-ship/tess-ship.log`, `~/.tess-ship/tess-ship-check.log` or run `tess-ship status`.

The first `tess-ship` run moves `~/.t3-ship` to `~/.tess-ship` and leaves `~/.t3-ship` as a link, so an older app build still reads the same state. `~/.local/bin/t3-ship` stays as a small forwarding shim to
`~/.local/bin/tess-ship`; the first run also retires `com.krish.t3-ship` and loads `com.krish.tess-ship`, so exactly
one launchd agent runs the 5-minute check. If both state directories are real directories, nothing is moved or
deleted: the run uses `~/.tess-ship` and logs a warning.

## Mac updates from GitHub

`fork-release.yml` builds Nightly from the `main` commit selected by `tess-ship` or verified by Daily Upstream Sync. Everything runs on GitHub's free
runners, so the iMac builds nothing and needs no Apple Developer ID.

- `typecheck` checks one package at a time. The bundle job validates the version, release guard and source commit.
- `desktop_linux_x64` builds the AppImage and the `tess` server archive for omarchy and paperclip-vps.
- `desktop_mac_arm64` builds the Mac app on `macos-26` with no Apple credentials. It is ad-hoc signed, so Electron's
  own installer rejects it by design: the release carries `app-update.yml` naming this repository so the app's
  **Update** button works, but `tess-ship` installs what the feed offers instead of Electron.
- `cli_linux_arm64` builds and smoke-tests the Linux arm64 server archive.
- `publish` waits for type checks and all platform builds, writes the Mac checksums and
  [highlights](#nightly-highlights), verifies `nightly-mac.yml` and publishes the prerelease.
  The Mac updater takes the highlights from that version’s release. Replacing a staged update
  keeps the earlier highlights only when they belong to the same installed base.

`tess-ship check` takes the newest non-draft release that has both `T3-Code-<version>-arm64.zip` and its `.sha256`,
compares it with the installed `CFBundleShortVersionString`, and stages it only when it is newer, the internal disk has
2 GB free, the checksum matches, and the app inside has the right bundle id, the right version, a valid signature and
no update feed except this fork's own. A version that failed its launch check is staged one more time (a slow first
start can be bad luck); after a second failure `check` refuses it until `tess-ship resume` or a newer release, so one
broken build cannot be re-offered forever. Run `tess-ship setup` once per machine: it installs the tool to
`~/.local/bin/tess-ship` (with the compatibility shim at `~/.local/bin/t3-ship`), makes the local signing certificate below, and loads
`~/Library/LaunchAgents/com.krish.tess-ship.plist`.

### One signature across updates

macOS ties the permissions Krish grants (microphone, screen recording, folders) to the app's code signature. GitHub's
builds are ad-hoc signed, so each one looked like a new app and every update asked for them again. After checking
GitHub's signature, `tess-ship check` re-signs the staged app with a local certificate, "T3 Code Fork Signing": first the
helper programs and native modules under `Contents/Resources`, then the app and its frameworks. The app's identity is
then its bundle id plus that certificate, which stays the same from build to build.

- The certificate is self-signed and lives in its own keychain, `~/.tess-ship/signing/t3-ship.keychain-db`, unlocked by
  a random password in `~/.tess-ship/signing/keychain-password` (owner-only). The 5-minute launchd check signs with no
  keychain prompt. The key never leaves the iMac, and the keychain is not in the login keychain's search list.
- If the certificate is missing or signing fails, `check` stages GitHub's ad-hoc build and says so in the log; updates
  never block on signing. `tess-ship setup` makes the certificate if it is missing.
- The first signed build asks for permissions once more; later builds keep them. Deleting the certificate or its
  keychain resets every grant again, so keep `~/.tess-ship/signing` when cleaning up.
- Another Mac makes its own certificate with `tess-ship setup`; permissions are per machine anyway.

## The Update button in Nightly

Nightly shows the existing Update button and release notes as soon as Tess Ship publishes a verified stage.
Each version shows [Nightly highlights](#nightly-highlights) under **T3 upstream updates**
and **Tess updates** when applicable, with the newest version first.
If Tess Ship stages a newer build before you update, the button offers it and keeps the intervening builds’ notes.
Closing the notes or quitting Nightly leaves the stage available.

Click **Update** and use **Restart and install** to apply the build. If this computer is hosting Tess, choose
whether to move her or restart here. You can take your time. Cancel keeps the download ready. Once you confirm,
Nightly asks Tess Ship to install the selected version and shuts down cleanly. Tess Ship verifies the selection,
swaps in the build and reopens the app. Other builds still use the regular desktop updater.

Upgrading from a Nightly that starts its installer before the quit dialog adds one step. After Nightly closes,
choose **Install and reopen** in the Mac dialog. **Leave staged** keeps the installed copy and download intact.
If Nightly was reopened or the download changed, use **Update** again. The older app cannot report cancellation,
so the helper waits up to 15 minutes for it to close and always checks with you before replacing it.
You can press **Update** again immediately after cancelling. The new request replaces the earlier one.

For very old builds that cannot pass a version to the helper, run `tess-ship install --from-app <version>`
once with the selected build staged and Nightly open. Then quit Nightly and choose **Install and reopen**.

## Krish's other machines

The fork release also includes the Linux server archive and AppImage.

"Update everything" on the Mac moves every machine here that is behind, and each machine's own row in the update
dialog does the same for that machine. A machine updates in whichever of these ways applies:

| How the server runs                                                                   | What updates it                                                                  |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The desktop app's own backend (the iMac)                                              | the desktop app's update, on its track                                           |
| omarchy's desktop app                                                                 | `tess-omarchy-update --install-and-restart`, named by `TESS_SELF_UPDATE_COMMAND` |
| `tess service install` on Linux — the unit runs `~/.tess/bin/tess __service-launcher` | T3 Code's service launcher, which restarts the server itself                     |
| Any other install that sets `TESS_SELF_UPDATE_COMMAND`                                | that command, after T3 Code stages the release and points `tess` at it           |
| Anything else                                                                         | nothing: the row says "needs a manual update" and why                            |

`TESS_SELF_UPDATE_COMMAND` is for an install T3 Code cannot restart by itself, such as a hand-written unit that
runs `~/.local/bin/tess` directly. T3 Code downloads and verifies the release, moves the `tess` launcher to it, runs the
command with the version as its last argument, and the app that reconnects is what proves the new version came up.
The command must restart the service, e.g. `systemctl --user --no-block restart t3code.service`. Machines on another
track or on a preview build still skip, with the reason on the row. Other machines (SSH, `tess update`, service
launcher, self-update and release metadata) read `TESS_RELEASE_BASE_URL` first. Both `T3CODE_SELF_UPDATE_COMMAND`
and `T3CODE_RELEASE_BASE_URL` remain accepted as legacy fallbacks; when both spellings are set, the `TESS_` value wins.

- **paperclip-vps** runs the `tess` server (`systemctl --user` unit `t3code.service`, as root). Its drop-in
  `t3code.service.d/fork-releases.conf` sets `TESS_RELEASE_BASE_URL` (or legacy `T3CODE_RELEASE_BASE_URL`) to the fork's releases, so "Update everything"
  on the Mac updates it to the Mac's version. The unit starts the launcher, so T3 Code restarts it itself and it
  needs no updater command.
- **omarchy** runs the desktop app unpacked under `~/.local/share/t3code/current/` (never the AppImage itself: its
  FUSE mount can vanish and kill the app). The `tess-omarchy-update.timer` user timer runs `scripts/fork/omarchy-update`
  every 15 minutes: it unpacks a new release beside the old one and points `current` at it. The new version runs the
  next time T3 Code starts there.
  The same run installs the only launcher, `~/.local/bin/tess-omarchy-run` (with forwarding shims at the old
  `t3-omarchy-*` paths), the `t3code.service` user unit, and the
  `t3code.desktop` entry that calls the launcher, so no menu entry pins a version the cleanup then deletes. `t3code.service`
  keeps its name because the server's own self-update, restart and service detection know that unit. The unit
  exports `TESS_SELF_UPDATE_COMMAND` and `TESS_RELEASE_BASE_URL` (the fork's releases, as on paperclip-vps;
  without it a remote update fetches upstream's server archive, which has no fork version) and runs the app with `Restart=on-failure`: an OOM kill or a crash brings it
  back within seconds, quitting the app (exit 0) stays quit, and a remote update runs
  `tess-omarchy-update --install-and-restart <version>` so the machine swaps `current` and restarts into that exact
  release. Copy the updated script to `~/.local/bin/tess-omarchy-update` before installing the first release with a
  `tess` executable. It writes the unit for the executable in the selected AppImage and can still select an older
  AppImage with a `t3code` executable.

## Providers

Every provider T3 Code runs is updated from T3 Code: the row button in Settings, "Update everything", and the
`autoUpdateProviders` preference all use the same path. "Update manually using …" appears only for an install T3 Code
cannot prove it owns. See [03_providers.md](../internals/03_providers.md).

| Provider                                                  | How it updates                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Codex, Claude, OpenCode, Pi                               | its own updater when the install is proven T3 Code's, else npm/Homebrew/mise (Claude also `claude update`) |
| Grok Build                                                | ships inside Tess, so it updates with the app                                                              |
| Antigravity                                               | its installer path, when T3 Code owns the install                                                          |
| ACP Registry agents (Copilot, Cline, DeepSeek Harness, …) | T3 Code installs the newest registry version into `~/.t3/tools/<agent>` itself                             |

An ACP Registry instance that sets its own command (`commandPath`) is the user's install, so it stays manual: T3 Code
will not replace a binary it did not write. Everything else in `~/.t3/tools` is T3 Code's, and one click installs the
newest version beside the old one and points the instance at it.

Bun global installs are recognized by the configured `BUN_INSTALL` root (`bin/*` and
`install/global/node_modules/*`), not only `~/.bun/bin`, and a symlink that resolves through `.bun/install/global`
is still treated as T3 Code's.

An owner can set `TESS_PROVIDER_UPDATE_COMMAND` on a provider instance to supply a custom one-click updater. The value
is an executable plus arguments, without a shell: quotes group an argument with spaces, while shell syntax, control
characters, `~` and unclosed quotes are refused. A valid command runs with the provider's environment and supersedes
the ownership check, with progress and a clear exit error in Settings. An invalid value turns one-click updates off
for that provider and shows the parse error (including "Needs attention") instead of falling back silently. The legacy
`T3CODE_PROVIDER_UPDATE_COMMAND` is read only when the new name is unset; setting the new name to a blank value
explicitly disables the override. Custom commands only install the latest version; an exact-version install is refused.

Tess Entity replicates connector commands, arguments, and environment settings to every host. Secret values move through the encrypted handoff.

## Branches

- `main`: what the app runs. It is Theo's code plus Krish's shipped changes.
- `tess/local-voice-pipeline`: the Tess voice work. It is not in the app until Krish says to ship it.
- `origin/main`: the fork on GitHub. `tess-ship` pushes `main` there, and `.github/workflows/upstream-sync.yml` merges
  Theo's `main` into it daily; `tess-ship sync` brings that back.

## T3 Connect is deleted, not switched off

Krish deleted his T3 Connect account. Machines reach each other directly, over Tailscale, or over SSH, so the fork
deletes Connect instead of leaving it dormant behind blank build config.

Removed:

- `infra/relay/`, the relay deployment workflows, and the Alchemy dependencies and patches only the relay used.
- The desktop Clerk bridge, its preload bridge, CSP and request-header exceptions, passkey native packages, and the
  `tess auth connect-device` CLI.
- Relay deployment and tunnel clients, Connect sign-in/account surfaces on web/desktop/mobile, Connect settings, and
  cloud-account composer draft archival.
- Connect environment variables and public configuration from this fork's release path.

Kept deliberately:

- Local pairing (`tess pair` and `t3code://pair` links), LAN routes, Tailscale HTTPS routes, desktop-managed SSH, peer
  links, MCP OAuth, provider usage and quotas, scheduled tasks, and server self-update.
- Legacy relay/t3-connect catalog decoding in `packages/client-runtime` only so old saved routes can be deleted on
  load instead of breaking startup.
- `<T3 home>/clerk/` cleanup in `apps/server/src/connectCleanup.ts`, because old installs may still have that cache.
- Legacy relay auth scope strings in `packages/contracts/src/auth.ts`, because old credentials and the upstream App
  Store mobile app may still carry them in wire data. They grant no Connect or relay authority in this fork.

Upstream syncs will conflict in the files this deletion touches. Resolve by keeping the deletion: if Theo adds a
feature to a Connect file, port the part that does not need Connect, and drop the rest.

## Testing a fix

Krish uses one app: **Tess (Nightly)**. His real threads live only there, in `~/.t3/userdata`.
There is no standing Dev app and no copy of his threads.

- Test in your own worktree with throwaway data: unit tests, `vp run dev` against an empty
  `--home-dir` under `/private/tmp`, or `test-t3-app`. Start it yourself and stop it when done.
- Never copy `~/.t3/userdata` into a test app. A test needs a thread, so create one there.
- When Krish should see a change before it ships (a visual change, say), start the dev app from your
  worktree with a fresh `--home-dir`, tell him it is open, and stop it after he looks.
- Then ship with `tess-ship merge`. If something is in Nightly, it shipped; if not, it hasn't.

## Local staging, independent of DellSSD

`tess-ship` keeps its staged, pending and previous bundles under its state dir (`~/.tess-ship`) by
default. `TESS_SHIP_STAGE_ROOT` opts into a dedicated local APFS folder for those bundles instead;
the live app's stage location does not change until that is set deliberately. One stage root is
read by all three consumers: `tess-ship` resolves env, then the `~/.tess-ship/stage-root` pointer
file, then the state dir; the launchd plist carries the env var when a custom root is set, and the
desktop handoff reads the same pointer file. A stage root on `/Volumes/DellSSD` (or `~/.dellssd`)
is refused before anything is downloaded or written, so staging and rollback stay usable while
DellSSD is wedged. Capacity is checked before downloading and scaled to the artifact (about 3x
the zip plus 1 GiB margin), so a roughly 1 GB update needs about 4 GiB free rather than any fixed
floor. Rollback from a local stage was proven under a simulated DellSSD wedge in
`scripts/fork/tess-ship.test.zsh`; a Dev-app pass during a real wedge still needs Krish.

## Daily upstream sync

The [daily run](https://github.com/Flame119052/tess/actions/workflows/upstream-sync.yml)
takes every outstanding commit from `pingdotgg/t3code` on `main`, verifies the result on Tess
and requests a [Nightly build](https://github.com/Flame119052/tess/actions/workflows/fork-release.yml)
for that exact merge. When you are ready, choose **Update** in
Nightly and confirm the restart. The sync never restarts the running app.

The target is **one sync at 09:47 in India** (04:17 UTC). On the iMac, run
`tess-ship setup --daily-sync` once with GitHub CLI signed in to an account that can
dispatch the fork workflow. This aligns the existing five-minute update check with
09:47. It asks GitHub to start the sync if no run has appeared. GitHub also schedules
the same workflow independently so it can run while the Mac sleeps. The Mac checks
again on wake or after a network failure. Each check reads GitHub history before
requesting a missing start. Pausing local installs leaves the remote sync active.
Normal `tess-ship check` calls never request a sync.
Run `tess-ship setup` without the flag to return to GitHub scheduling alone.

Both triggers wait in the same queue, even when a manual run is in progress. A second
entry may appear in Actions, but it skips the merge, model and release.
A failed or cancelled attempt still counts. A late event
before 09:47 cannot take the new day's slot. If the history is incomplete, the workflow
stops before paid work. GitHub can queue a request or miss a scheduled event, so the
exact start depends on the iMac being awake and online and GitHub accepting the request.
The next day's sync includes every outstanding commit.

### What the run must include

Read the [fork map](FORK-MAP.md) before resolving conflicts. Bring over every applicable
feature, fix, security patch, migration, performance improvement, accessibility change,
translation, test and supporting document. Check web, desktop, the supported mobile app,
server, providers and shared code. Preserve Tess data compatibility and existing behavior.
In a mixed file, keep the useful parts from both sides. A whole-file choice that discards a
portable fix must stop the run. Do not drop a change just to get green checks.

Keep hosted Connect, Clerk, the relay, guest-link creation, upstream feedback, the separate
Nitro app, upstream deployments and package publishing out of Tess. The map lists the exact
paths. It also protects Tess branding, release tooling and update instructions. The resolver
can edit only conflicting files and files flagged for removed integrations. It must report
uncertain files as blocked. An omitted integration outside the map needs a matching policy
flag and one of the reasons in the map.

Open the run’s **upstream-report** artifact to trace every incoming commit to its paths.
It distinguishes included, adapted, already present, excluded, regenerated and superseded
changes. A later upstream commit can undo an earlier one. Both remain in the report. An
unexplained missing file or unrelated edit stops the merge. A conflict resolution cannot
delete a file that upstream kept. Changes to workflow permissions, renumbered Tess database
migrations and missing or reordered new migrations also stop the run. The report checks file coverage.
Review the diff and focused tests when a behavior spans several files.

### How the run publishes

When T3 adds a numbered database migration, keep the shipped Tess registry intact. The sync
moves each new file to the next available Tess number. Match the import, registry entry
and upgrade tests to that name. The final check compares the moved file byte for byte
with upstream and rejects a changed order, a reused name or a missing entry.

When T3 changes its agent context budget, the sync measures the merged instructions and
tool list with the server's budget test. It updates only that file, then runs the test
again with updates disabled. The resolver never guesses the byte counts. A changed
budget format or a failed measurement stops publication.

The sync reconciles translation catalogs by message key.
Competing edits to one key go to OpenCode with the remaining conflicts and fork-policy changes.
The sync refreshes the lockfile from the merged workspace with scripts disabled,
starting from the fork lockfile when the two copies conflict. If catalogs changed, regenerate
them from the merged sources. Keep the merged wording and remove stale messages.
A new feature can reuse text from an old screen that Tess left out. In that case, restore
translations from the exact upstream commit only when the English text matches and each
language has a translation. When only the name changes from T3 Code to Tess, reuse the
translated text if exactly one retired message matches and every language contains the
same brand name. A missing translation, other wording change or change to a retained
translation stops the run. Verification installs the frozen
lockfile and runs `vp run check:changed` on the exact candidate before a fast-forward.
The sync and release tests run from the trusted fork base. Before moving `main`, the job
requires that same base and confirms GitHub can run **Fork Release** for an update. The check
uses the same GitHub identity that checked out the trusted fork for publication. Anonymous
requests can fail with HTTP 403 on a shared runner. If GitHub
cannot confirm that the workflow is active, the run stops and reports the problem. It never
changes workflow settings. If a write loses its reply, the job checks whether the exact
candidate is already on `main` before reporting failure.

A verified merge with a changed tree triggers the existing **Fork Release** workflow.
The release must match the bot request, current `main` and both checked parents. The version
uses the merge time in India. If a Nightly on the checked base already used that number,
it takes the next number for that day. A retry keeps the same number. The sync confirms the
tag, published prerelease, Mac zip,
checksum and update feed. A lost dispatch reply is checked without sending another request.
Dry runs, failed checks, a moved branch and batches with no net change do not start builds.
Only the verified upstream merge ships through this path. Independent Tess changes still use
`tess-ship merge`. No app bundle is built on the Mac.

The resolver reserves each request's
worst-case cost under an $80 inference budget using the configured prices and model limits.
Conflict resolution has 24 minutes. Blocked runs open an issue with the reason and, when available,
the upstream commits that touched the unresolved paths in
[Flame119052/tess](https://github.com/Flame119052/tess/issues).

The default is OpenAI GPT-6.2 Sol using the existing `OPENAI_API_KEY` Actions secret. The
resolver uses the Responses API with storage off. It passes encrypted reasoning between
tool calls and counts input and output tokens from the completed response. If usage is missing
or the provider rejects a request, it reserves the full cost and stops. The run summary
separates the estimate from reported tokens and the maximum reserved for missing readings.
The next request can exceed the run cap even when the account has credit. The sync cannot
read the account balance. Failure reports can
identify known error codes and fields but never copy the provider's message. To switch
to Gemini, use the commands below and paste a Gemini API key from a Google Cloud project with
active billing when `gh` prompts. Gemini defaults to Neon when `SYNC_MODEL` is unset.

```sh
gh variable set SYNC_PROVIDER --repo Flame119052/tess --body gemini
gh variable set SYNC_MODEL --repo Flame119052/tess --body gemini-4-neon
gh secret set SYNC_API_KEY --repo Flame119052/tess
```

To restore the OpenAI default, set `SYNC_PROVIDER` to `openai` and `SYNC_MODEL` to
`gpt-6.2-sol` with the same variable commands.

Change `SYNC_MODEL` to select another model. For OpenCode Console, set `SYNC_PROVIDER` to
`opencode` and choose a paid Chat Completions model ID. For another compatible Chat Completions
endpoint, set it to `openai-compatible` and set `SYNC_BASE_URL` to the API base URL (defaults to
`https://api.openai.com/v1`). Then rotate `SYNC_API_KEY` to the selected provider's API key.
Set `SYNC_CONTEXT_TOKENS` to that model's context limit and set both USD-per-million prices to
the highest text rates that apply to any request the model can accept.

```sh
gh variable set SYNC_PROVIDER --repo Flame119052/tess --body opencode
gh variable set SYNC_MODEL --repo Flame119052/tess --body "$model_id"
gh variable set SYNC_CONTEXT_TOKENS --repo Flame119052/tess --body "$context_tokens"
gh variable set SYNC_INPUT_USD_PER_MILLION --repo Flame119052/tess --body "$input_price"
gh variable set SYNC_OUTPUT_USD_PER_MILLION --repo Flame119052/tess --body "$output_price"
gh secret set SYNC_API_KEY --repo Flame119052/tess
```

For an OpenAI-compatible endpoint, use `--body openai-compatible` on the provider command and
`gh variable set SYNC_BASE_URL --repo Flame119052/tess --body "$api_base_url"`.
GPT-6.2 Sol on the `openai` route and Gemini 4 Neon, Carbon, and Hydrogen have built-in pricing.
Set either price variable to override its default. Other models require both prices and a context limit.

### Recover a missed or blocked sync

Check **Daily Upstream Sync** and **Daily Upstream Sync (iMac)** in Actions. The latter
appears as a workflow dispatch. Check their summaries, the report artifact and both
branch tips. On the iMac, `~/.tess-ship/tess-ship-check.log` records the confirmed run URL.
After 09:47, `tess-ship check --daily-sync` uses the same daily limit to recover a
missing start. An ordinary manual dispatch bypasses that limit for deliberate recovery.
If the merge landed but publication failed, check **Fork Release** and the version tag first.
If the build is running, let it finish. If the complete release exists and its tag points
at the candidate, stop. If it failed, repair the build or retry the failed release for that
same commit. A tag pointing to another commit must never be moved. Keep a newer `main` intact.
Do not rerun the sync to fix a release failure.

For a missing merge, check both branch tips. A delayed run can still
arrive. If the candidate already landed, no replay is needed. Otherwise resolve the blocker and
start a new dispatch from current `main`. Rerunning an old job would reuse its old base.
A dry run and a publishing dispatch each have their own inference budget. Review the dry run
and any intervening commits before requesting publication. Never force an old bundle onto a
newer branch or reuse an incomplete draft merge.

```sh
gh run list --repo Flame119052/tess --workflow upstream-sync.yml --limit 10
gh workflow run upstream-sync.yml --repo Flame119052/tess --ref main -f dry_run=true
gh workflow run upstream-sync.yml --repo Flame119052/tess --ref main -f dry_run=false
```

Dry runs show the result in the Actions summary and leave branches, issues and releases alone.
If verification passed but the release check stopped publication, confirm the current main
and **Fork Release** state before another attempt. Check the saved candidate against the
run’s base, upstream parent and report. A recovery can use that verified merge as the base
of a Tess repair through `tess-ship merge` while main still matches the first parent. Recheck
the repair and keep the merge’s original parents. This avoids paying to resolve the same
conflicts again. If main moved, start with a fresh dispatch.

GitHub may require the existing `SYNC_PUSH_TOKEN` secret for commits that touch workflow files.
That token needs Contents and Workflows write access on this fork. The inference key and the
publish token are used in different jobs.
