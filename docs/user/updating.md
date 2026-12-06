# Updating Tess

Tess publishes Nightly builds on [GitHub Releases](https://github.com/Flame119052/tess/releases). You can use the release notes to see what changed before installing.

## Update the desktop app

Use the sidebar update button when Tess offers a version. On Macs set up with `tess-ship`, the app hands off staging and the new build takes over when you quit. You can also download the new disk image and replace the app after quitting. For Linux, download the new AppImage from the same release page.

## Update a server or provider

Run `tess update` on the server host to update an install made with the Tess CLI installer. Restart a running background service with `tess service restart` if it still needs to pick up the new version. For a version mismatch, update the client or host named in the connection notice.

To update a coding agent, use **Update now** on its card in **Settings → Providers**, or follow the provider's own update instructions when the card calls for a manual update. Existing turns can finish on the runtime they started with.

## Continue threads after restarts

Use **Settings → Maintenance → Continue threads after restarts** to resume supported active turns when a server comes back after a restart. Threads that are waiting for input or approval, settled, snoozed, or archived wait for you. If the same unfinished turn repeatedly crashes, it waits for a new message.

For an older database, see [Thread migration](./thread-migration.md).
