# Install Tess

Install Tess where the agents and repositories live. Then work in the desktop app or browser, or connect a compatible mobile client.

## Requirements

A thread needs an installed, signed-in provider. Open Tess first if you want to set it up on the [Welcome page](./welcome-page.md) or in **Settings → Providers**.

## Command line

For a Linux x86-64 server, install `tess` to `~/.local/bin` from the fork's GitHub releases.

```bash
# Linux x86-64
curl -fsSL https://raw.githubusercontent.com/Flame119052/tess/main/scripts/install.sh | sh
```

The current release workflow publishes the standalone CLI for Linux x86-64. macOS users get the launcher with the desktop app.

The installer defaults to Nightly. Set `T3CODE_VERSION=<ver>` to install a specific published version.

| Task                          | Command                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| Start server and open web app | `tess` (or `tess ./my-project`)                                           |
| Start server without browser  | `tess serve`                                                              |
| Set up remote access          | `tess up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `tess service install` ([Background service](./background-service.md))    |
| Update                        | `tess update`                                                             |
| Reclaim database space        | `tess doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `tess uninstall`                                                          |

If a server is already using the data directory, use `tess pair` to reach it or start another with a different `--base-dir`. Use `tess --help` to list commands.

### Intel Macs

The fork's Mac releases target Apple Silicon. On an Intel Mac, build the server from source. [Development setup](../operations/00_development.md#first-checkout)

```bash
git clone https://github.com/Flame119052/tess
cd tess && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download an Apple Silicon disk image or Linux x86-64 AppImage from [Tess releases](https://github.com/Flame119052/tess/releases). Use those artifacts for this fork.

- **Apple Silicon.** Open the `.dmg`, drag Tess into **Applications**, and launch it.
- **Linux x86-64.** Mark the downloaded `.AppImage` executable and open it.

<<<<<<< HEAD
### The `tess` command
=======
If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Linux AppImage**: `chmod +x ./T3-Code-*.AppImage && ./T3-Code-*.AppImage` (x86_64 and ARM64). `.deb` self-updates with a password prompt; update AUR packages via your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.t3code` to `environment.systemPackages` or `home.packages` (`t3code-desktop` launches the app; `t3` is included). Update via Nix rather than the in-app updater.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

During the launcher transition, existing launchers owned by the app or installer can also accept `t3`. Regenerate your completions with `tess --completions zsh`, substituting your shell if needed.

The desktop app sets up its bundled `tess` launcher when you first run it. Manage it under **Settings → About → tess command**. If you use **Add to PATH**, open a new terminal.

- Run `tess app` or `tess app ../my-project` to open a folder in desktop. You can also drop folders on the app's sidebar.

### Windows Subsystem for Linux

For a source-built Windows desktop, select a WSL distro under **Settings → Sharing & access** to run projects and agents inside it. Install their CLIs in that distro. Tess sets up its server runtime in WSL.

## Mobile app

This repository includes iOS and Android clients. To connect a compatible mobile build, use direct [remote pairing](./remote-access.md). The About page has mobile setup information.

- The phone and host need compatible protocol versions. GitHub releases for this fork provide desktop and server assets.
- If the client crashes on startup, reopen it and use **Settings → Diagnostics** to copy recent startup reports.

## Providers

Select the host in **Settings → Providers** on web or desktop and enable the providers you want. Install and authenticate on that host.

<<<<<<< HEAD
| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                      | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **OpenDesign**   | Install OpenCode and add OpenDesign with an OpenDesign Cloud API key.                                                    | [OpenDesign](./opendesign.md)             |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |
=======
| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

- If a version manager or other install puts the executable outside the server's `PATH`, set **Binary path** on the provider instance.
- Use **Update now** on outdated cards when Tess recognizes the install. Supported sources include Homebrew, mise `latest`, npm, pnpm, Yarn, Bun, Volta, Vite+, and supported CLI updaters. Update Nix, Chocolatey, or pinned mise installs manually.
- Add an instance for each separate login, key, or endpoint. Mark credential environment variables as sensitive.

### Provider check timeouts

To let a slow provider take longer to report ready, set its probe deadline in milliseconds in the environment, systemd override, or `service.env`, then restart. For example:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 tess serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide](./README.md) for how Tess connects clients to an environment.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Tess](./updating.md) for desktop, server, and agent updates.
