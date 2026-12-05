<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Tess icon" />
</p>

<h1 align="center">Tess</h1>

<p align="center">A personal fork of T3 Code, the open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/Flame119052/t3code/releases"><strong>Download</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/Flame119052/t3code/issues">Issues</a>
</p>

> **This is an unofficial fork of T3 Code. It is not affiliated with, sponsored by, or endorsed by T3
> Tools, Inc., and issues with this build belong in [this repository's
> tracker](https://github.com/Flame119052/t3code/issues), not upstream's.**

Tess runs the coding agents already installed on your machine and gives them one interface on desktop,
in a browser, and on a phone. It is built from T3 Code's MIT-licensed source, and the parts that exist only
for T3 Tools' own service and accounts are on their way out; what the fork changes, and why, is tracked in
[the fork's own docs](./docs/fork/README.md) and [issue #34](https://github.com/Flame119052/t3code/issues/34).

It drives Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any
[ACP](./docs/user/providers-acp.md) agent. Your subscriptions stay yours: Tess does not resell tokens, it
drives the agents you are already signed in to.

## Install

### Desktop app

[Releases](https://github.com/Flame119052/t3code/releases) holds the arm64 Mac build, the Linux
AppImage, and the Linux server archive, newest first. The Mac build updates itself from this repository,
so later releases arrive when you quit the app.

There are no Homebrew, winget, scoop, AUR, or Nix packages for this fork; those names belong to
upstream's releases.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://raw.githubusercontent.com/Flame119052/t3code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/Flame119052/t3code/main/scripts/install.ps1 | iex
```

Both follow the nightly train by default, because that is what this fork publishes. To try it once
without an install, run `npx t3@latest`.

### Phone

The iOS and Android apps on the app stores still connect to this server; [remote
access](./docs/user/remote-access.md) has the pairing steps.

### Sign in to an agent

Tess needs one agent that is installed and signed in. For example, install [Claude
Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex
CLI](https://developers.openai.com/codex/cli) and run `codex login`.
[Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Development

The [development runbook](./docs/operations/00_development.md#first-checkout) builds from source, and the
[architecture overview](./docs/internals/01_architecture.md) explains how it works. This fork merges
upstream's `main` daily; [the fork's docs](./docs/fork/README.md) explain how a change reaches the app.

## Security

Report a vulnerability through this repository's private vulnerability reporting; see
[SECURITY.md](./SECURITY.md).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

The MIT license covers source code only. It grants no rights to T3 Tools, Inc.'s trademarks or branding,
including the **T3 Code** name, wordmark, logos, and application icons. See
[TRADEMARK.md](./TRADEMARK.md) for the full policy, which this fork follows: it does not use upstream's
branding to suggest official status or affiliation.
