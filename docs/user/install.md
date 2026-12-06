# Install Tess

Install Tess where your repositories and coding agents run. After setup you can connect from another device. [Remote access](./remote-access.md)

## Desktop app

Download a Nightly build from [Tess releases](https://github.com/Flame119052/tess/releases).

- **Apple Silicon macOS.** Open the arm64 disk image and drag the app to Applications.
- **Linux x86-64.** Download the AppImage, make the file executable, and open it.

The desktop app bundles the `tess` command. Manage its shell launcher in **Settings → About → tess command**. Run `tess app ./my-project` to open a project folder in the desktop app.

### Intel Macs

The release workflow builds the Mac app for Apple Silicon. To run a server from source, see the [development runbook](../operations/00_development.md#first-checkout).

## Command line

On Linux x86-64, the installer fetches the fork's Nightly CLI archive from GitHub. You can set `T3CODE_VERSION` to a specific version.

```sh
curl -fsSL https://raw.githubusercontent.com/Flame119052/tess/main/scripts/install.sh | sh
```

Run `tess` to open the web app or `tess serve` to run without opening a browser. If a server is already running, use `tess pair` to connect to it. For an always-on host, see [Background service](./background-service.md).

## Mobile app

The iOS and Android clients live in this source tree. For a mobile client that supports direct pairing and the host's protocol version, follow [Remote access](./remote-access.md). The Tess release workflow publishes desktop and server artifacts.

## Providers

In **Settings → Providers**, select the environment where the agent will run. Enable a provider, then install and sign in on that host if the provider card does not handle setup for you. If Tess cannot find a CLI on the host's PATH, enter the executable under **Binary path**.

- [Codex](./providers-codex.md), [Claude](./providers-claude.md), and [Cursor](./cursor.md)
- [OpenCode](./providers-opencode.md), [Grok Build](./providers-grok.md), and [Antigravity](./providers-antigravity.md)
- [Kiro](./providers-kiro.md), [Pi](./providers-pi.md), [Muse Code](./providers-muse.md), and [fx](./providers-fx.md)
- [ACP providers](./providers-acp.md), including agents you add through the ACP Registry

Open a project folder and start a thread after your provider is ready. [Working with threads](./thread-sidebar.md)

### Provider check timeouts

A working CLI can take longer to respond on some hosts. To give Codex or Claude 60 seconds for a readiness check, set the corresponding variable before starting the server.

```sh
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 tess serve
```

For a background server, set the variable in the [service environment](./background-service.md#configure-the-service-environment) and restart.
