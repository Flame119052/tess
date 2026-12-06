# Data and privacy

Tess is Krish's fork of T3 Code. It keeps everything on the machine that runs it and sends nothing
to the T3 Code team: no usage events, no analytics, no crash reports, no connection traces.

## What stays on this machine

Everything the app writes lives in its T3 home folder, `~/.t3` by default; `T3CODE_HOME` (or
`--base-dir`) points it somewhere else. Nothing in there is uploaded anywhere.

- **Your work.** Threads, messages, turn history, projects, and worktrees, in `userdata/statev2.sqlite`,
  plus whatever Git checkouts those threads use.
- **Files you hand it.** Attachments and screenshots in `userdata/attachments/`, and browser captures in
  `userdata/browser-artifacts/`.
- **Settings.** `userdata/settings.json`, `userdata/keybindings.json`, themes, and each provider
  instance's own configuration.
- **Secrets.** Passwords and tokens the app has to hold itself are sealed in `userdata/secrets/` and
  readable only by your user account. 1Password references are kept as references, so the value is
  fetched from 1Password when it is used, not stored here.
- **Logs and diagnostics.** `userdata/logs/`, including provider events, terminal scrollback, and the
  server trace. These are what **Settings → Maintenance → Diagnostics** shows you.
- **Identity for pairing.** An environment id and the credentials devices pair with, so your phone and
  other computers can reach this one. They are used only between your own machines.

Delete `~/.t3/userdata` and the app's own history is gone with it. Back it up before a major update;
[Threads from older versions](../user/thread-migration.md) and [Secrets](../user/secrets.md) cover that
in detail.

## What leaves this machine

Only what you ask for, or what the app cannot work without:

- **Prompts go to your provider.** The coding agent you run (Claude Code, Codex, Cursor, and so on)
  talks to its own vendor from this machine under your own subscription or API key. Tess never sits in
  the middle and never sees that traffic.
- **Updates come from GitHub.** The desktop app asks this fork's GitHub releases whether a newer build
  exists. That request carries no history, prompts, or identifiers beyond what GitHub itself records.
- **Remote access goes where you point it.** Pairing links, LAN and Tailscale addresses, and SSH
  connections carry your work between your own machines, never through a Tess or T3 Code server.
- **Diagnostics you export yourself.** If you set an OpenTelemetry endpoint in Diagnostics, the server
  sends traces there — the receiver you named, and nothing else. See
  [Export diagnostics](../user/diagnostics.md#export-diagnostics-to-your-own-opentelemetry-receiver).
- **Services you connect.** Git hosting for pull requests and issues, and the web pages you open in the
  built-in browser, see their usual traffic.

## What it does not do

There is no analytics client in this build, no install id, and no telemetry endpoint. A managed policy
that denies usage data still parses, because old policy files must keep loading, but it has nothing to
switch off.
