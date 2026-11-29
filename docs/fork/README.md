# Krish's fork: from "fix this" to the fix running in his app

Read this before changing anything in this repo. It overrides nothing in `AGENTS.md`; it adds how a change reaches
Krish.

## The one rule

**A ticket is done when the fix is in the app Krish uses, not when it is on a branch.**

Use **T3 Code (Nightly)** for day-to-day work. It lives in `/Applications` on the iMac and stores the
working threads in `~/.t3/userdata`. Until the first signed fork release is installed, `t3-ship` builds
Nightly from local `main`. After that, Nightly gets updates from the fork's GitHub releases.

When Krish tells you about a problem, that is permission to fix it and ship it to his iMac. Do not ask whether to
merge, open a PR or ship. Ask first only for:

- pushing anything to GitHub yourself (the fork is public). `t3-ship` pushes `main` and publishes its release; nothing
  else goes up, and `tess/local-voice-pipeline` never does
- changing omarchy or paperclip-vps by hand (they update themselves, below)
- deleting data, `sudo`, or touching his real threads (`~/.t3/userdata`)
- a problem too big for one change: ship the first slice, then ask about the rest

## The path

1. **Your own checkout, made from local `main`.** Never edit `~/Developer/t3code`: other agents commit there and the
   Dev app runs from it. Never edit `/Volumes/DellSSD/t3code/ship` by hand either: only `t3-ship` works there.
   - If T3 already put you in a worktree, check it is on `main`: `git merge-base --is-ancestor main HEAD`, or rebase it
     onto `main`.
   - Otherwise make one:
     `git -C ~/Developer/t3code worktree add /Volumes/DellSSD/t3code/<slug> -b fix/<slug> main`
   - The internal disk is nearly full. Worktrees and builds live on `/Volumes/DellSSD`.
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
7. **Commit on your branch.** Use a conventional title such as `fix(web): ...`.
8. **Ship it.** `t3-ship merge fix/<slug>`. It merges into `main`, typechecks, and starts the build. With Mac releases
   enabled, GitHub builds the update. Otherwise the local build is staged.
   - If it refuses (a conflict, a typecheck failure), fix that on your branch and run it again.
   - Never run `t3-ship` from inside `/Volumes/DellSSD/t3code/ship`.
9. **Tell Krish:**
   - what was wrong
   - what changed
   - the proof
   - How to apply the update. For a locally staged build, quit Nightly (Cmd+Q) and it reopens. For a signed
     GitHub release, use the update prompt in Nightly.

   You run inside that app, so never quit or kill it yourself.

10. **Clean up.** Remove your worktree (`git worktree remove`). Keep the branch.

## `t3-ship`

| Command                  | What it does                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `t3-ship merge <branch>` | Merge a finished branch into `main`, typecheck, build, stage                                                            |
| `t3-ship build`          | Build `main` as it is and stage it                                                                                      |
| `t3-ship sync`           | Merge Theo's latest (`origin/main`, kept current by the daily sync bot) into `main`. A conflict becomes its own ticket. |
| `t3-ship status`         | What the app runs, what is staged, what is on `main` but not in the app yet                                             |
| `t3-ship install`        | Retry the staged install after a copy was interrupted                                                                   |
| `t3-ship recover`        | Finish recording an interrupted install after Nightly starts healthy                                                    |
| `t3-ship rollback`       | Restore the previous app with Nightly closed                                                                            |
| `t3-ship release`        | Retry publishing the same version from its recorded source commit                                                       |

The installer copies and verifies the entire app on the internal disk before swapping it into
`/Applications` in one operation. If a shutdown interrupts the copy, the previous app is still
installed. If a shutdown follows the swap, open Nightly and run `t3-ship recover` after it starts.
If Nightly cannot open, quit it if necessary and run `t3-ship rollback` from Terminal. A failed
update keeps the pre-update database backup. Rollback swaps the app bundles and leaves the live
database in place. See `~/.t3-ship/ship.log` or run `t3-ship status` to check the install.

## Mac updates from GitHub

`fork-release.yml` builds Nightly from the commit recorded by `t3-ship`. To enable the Apple Silicon
Mac build, configure these Actions secrets in `Flame119052/t3code`.

- `CSC_LINK` and `CSC_KEY_PASSWORD` hold the Developer ID Application certificate export and its password.
- `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER` authorize notarization.

Set the repository variable `APPLE_TEAM_ID` to the certificate's Apple team ID, then set
`FORK_MAC_UPDATES` to `true`. Run `t3-ship build` to request a release. GitHub validates the
Developer ID, notarization ticket, pinned fork feed, update ZIP hash, and launches the packaged
app with test data before publishing.

Install the first signed version with `t3-ship install-release <version> <Apple-team-id>`. It checks the
downloaded bundle and stages it for the same safe swap. Once that build opens, use Nightly's
update prompt for later versions published from the same Apple team.

## Krish's other machines

The fork release also includes the Linux server archive and AppImage.

- **paperclip-vps** runs the `t3` server (`systemctl --user` unit `t3code.service`, as root). Its drop-in
  `t3code.service.d/fork-releases.conf` sets `T3CODE_RELEASE_BASE_URL` to the fork's releases, so "Update everything"
  on the Mac updates it to the Mac's version.
- **omarchy** runs the desktop app unpacked under `~/.local/share/t3code/current/` (never the AppImage itself: its
  FUSE mount can vanish and kill the app). The `t3-omarchy-update.timer` user timer runs `scripts/fork/omarchy-update`
  every 15 minutes: it unpacks a new release beside the old one and points `current` at it. The new version runs the
  next time T3 Code starts there.

## Branches

- `main`: what the app runs. It is Theo's code plus Krish's shipped changes.
- `tess/local-voice-pipeline`: the Tess voice work. It is not in the app until Krish says to ship it.
- `origin/main`: the fork on GitHub. `t3-ship` pushes `main` there, and `.github/workflows/upstream-sync.yml` merges
  Theo's `main` into it daily; `t3-ship sync` brings that back.

## Use Dev to test changes

**T3 Code (Dev)** runs code straight from `~/Developer/t3code`. On this Mac it currently runs the
local voice development branch. Its threads live at `~/.t3-tess/userdata`, a copy made for testing.
The two apps write to different databases. A conversation started or continued in one app stays
in that app.

Use Nightly when you want to keep the conversation. Use Dev when a change needs a test. The
`t3-tess-refresh` command replaces Dev's threads with a fresh Nightly snapshot while Nightly is
closed. Before a refresh, save any Dev-only threads you want to keep. If Nightly cannot start, use
Terminal and the rollback steps above.
