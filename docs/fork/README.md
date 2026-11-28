# Krish's fork: from "fix this" to the fix running in his app

Read this before changing anything in this repo. It overrides nothing in `AGENTS.md`; it adds how a change reaches
Krish.

## The one rule

**A ticket is done when the fix is in the app Krish uses, not when it is on a branch.**

The app is `/Applications/T3 Code (Nightly).app` on his iMac, built from local `main` by `t3-ship`. It never updates
itself. A change reaches it only through `t3-ship`. "Fix Provider Updates Across Machines" (27 Nov 2026) is the example
to avoid: the agent found the causes, wrote the fix and passed every check, then stopped at "on branch
`fix/provider-updates`, no PR". Nothing reached the app.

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
8. **Ship it.** `t3-ship merge fix/<slug>`. It merges into `main`, typechecks, builds the app (about 5 minutes) and
   stages it.
   - If it refuses (a conflict, a typecheck failure), fix that on your branch and run it again.
   - Never run `t3-ship` from inside `/Volumes/DellSSD/t3code/ship`.
9. **Tell Krish:**
   - what was wrong
   - what changed
   - the proof
   - "Quit T3 Code (Cmd+Q). It reopens on the new version by itself."

   You run inside that app, so never quit or kill it yourself.

10. **Clean up.** Remove your worktree (`git worktree remove`). Keep the branch.

## `t3-ship`

| Command                  | What it does                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `t3-ship merge <branch>` | Merge a finished branch into `main`, typecheck, build, stage                                                            |
| `t3-ship build`          | Build `main` as it is and stage it                                                                                      |
| `t3-ship sync`           | Merge Theo's latest (`origin/main`, kept current by the daily sync bot) into `main`. A conflict becomes its own ticket. |
| `t3-ship status`         | What the app runs, what is staged, what is on `main` but not in the app yet                                             |
| `t3-ship rollback`       | Put the previous app back (T3 Code closed, run from Terminal)                                                           |
| `t3-ship release`        | Publish the last build on the fork again, for omarchy and paperclip-vps                                                 |

When T3 Code quits, a small waiter installs the staged build and reopens the app. It keeps the previous app and an
instant copy of the threads database until the new version's server answers. If the new version does not start, it
puts both back by itself. The log is `~/.t3-ship/ship.log`, and every ship is listed in `~/.t3-ship/history`. The
script is `scripts/fork/t3-ship`, which `~/.local/bin/t3-ship` points to.

## Krish's other machines

Every `t3-ship` build also pushes `main` to the fork and starts `.github/workflows/fork-release.yml`, which publishes a
release at the same version as the Mac app (Linux server archive and AppImage, about 30 minutes). The machines follow
it:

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

## Trying a change live

The Dev app (`T3 Code (Dev)` in the Dock) runs whatever is in `~/Developer/t3code`, on its own copy of the threads.
`t3-tess-refresh` gives it a fresh copy. It is for watching a change, not part of shipping.
