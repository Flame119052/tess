# Updating Tess

Clients and hosts must use compatible protocol versions. Tess's Nightly releases publish desktop builds, the Linux CLI archive, and the macOS update feed in this repository.

## Update everything at once

Use the **Update** button in the web or desktop sidebar to update eligible providers, connected servers, and the app together.

- Hover to see the planned updates. Click while updates run to check progress by machine or retry an error.
- The confirmation shows what is offline or manual-only and how many threads will pause or resume.
- Use **Later** on a desktop restart countdown to restart when ready.

## Use the Nightly release feed

Tess publishes Nightly builds on [GitHub Releases](https://github.com/Flame119052/tess/releases). On a Mac configured with `tess-ship`, the app stages the offered update and installs it when you quit. Otherwise, open the new disk image after quitting and replace the app. Linux users can also download the new AppImage from the same release.

Use **Settings → About → Update track** to select among channels the desktop and connected installations can use. The standard Tess feed publishes Nightly. On a service with a compatible Stable archive available, an explicit downgrade uses `tess update --channel stable --allow-downgrade` on that host.

A database with schema changes unavailable on the target track blocks the switch. Change the track for a Mac desktop app on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** starts enabled. When the server comes back after an update, crash, or reboot, Tess resumes supported active threads. It also wakes threads waiting for subagents or monitors and tells them that background work stopped.

- A thread that needs approval, an answer, or a secret waits for you, as do archived, snoozed, or settled threads.
- After three consecutive crash recoveries of an unfinished turn, send a new message to continue.
- For V1 data, see [Thread migration](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).            |
| Installed `tess` CLI                | Run `tess update <version>` on the host (then `tess service restart` if you declined the restart prompt). |
| External package manager (Nix, AUR) | Update via your package manager.                                                                          |

Providers that use npm, Homebrew, or pnpm are checked from their host. Those checks use the host's own registry and proxy settings.

## Update providers

Under **Settings → Providers**, choose **Update now** on one card or **Update all** across environments. Active chats keep their running CLIs until they end. New sessions use refreshed models and runtimes. For automatic catalog refresh, enable **Settings → Maintenance → Provider update checks**.

## Mobile updates

- On mobile, open **Settings → Environments** to update connected hosts and their providers.
- Update the mobile client through its own distribution channel. Compatible over-the-air updates apply on the next app switch and keep drafts and queued messages.

## Troubleshooting

- For a connection version mismatch, update the client or server named in the notice.
- Retry a failed update once. Check that the intended host updated and that only one server uses its data directory.
- If you replaced the Mac app manually, open the new bundle from **Applications** and update the Dock shortcut if it still points to the old one.
- If desktop reports an incompatible database, use the build that last wrote to it or install a compatible update. Select **Update** if available or **Copy details** for a report.
