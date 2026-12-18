# FAQ

## Does Tess include an agent harness?

A harness supplies a model with tools and runs its execution loop. Tess starts and manages those harnesses, such as Claude Code or Codex App Server. Set up at least one provider before starting a turn.

Use Claude Code, Codex, Cursor, Grok Build, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, or a compatible [ACP agent](./providers-acp.md). [Provider setup](./install.md#providers)

## Why use Tess with my coding agent?

- Use existing provider logins together in one workspace.
- Run `tess up` on a host you can reach, then connect from another machine.
- With a compatible iOS or Android build, approve steps, steer threads, and review pull requests from the phone.
- The source is MIT licensed and can be forked under separate branding.

## Can I use my Claude Code subscription?

Yes. Sign in to Claude Code on the host. [Claude setup](./providers-claude.md)

## How much does Tess cost?

Tess is free. Your model and agent providers bill you under your own accounts. Use your network or HTTPS endpoint for remote access.

## Can I fork or redistribute Tess?

You can redistribute the source under the [MIT License](../../LICENSE). The upstream name and brand assets retain their trademark restrictions. Use separate branding and identify a public fork as unofficial and unaffiliated with T3 Tools, Inc. [Trademark policy](../../TRADEMARK.md)

## Why is my Claude 5-hour limit draining so fast?

An earlier Anthropic Agent SDK discrepancy was fixed in v0.1.7. For unexplained usage on an older host, [update the host](./updating.md).

## How do I use Tess remotely?

Run `tess up --lan` on the host for direct LAN access. You can also use Tailscale, managed SSH, or a reachable HTTPS endpoint. The agents keep running on the host. [Remote access](./remote-access.md)

## How do I use Tess on my phone?

Use a compatible iOS or Android client and pair it with your computer. Keep the host awake while the phone is controlling it. [Mobile app](./install.md#mobile-app) · [Remote access](./remote-access.md)

## Which account rules apply?

Tess uses the provider runtime and login you configure. Claude Code, Codex, Google Antigravity, Grok Build, Cursor, and ACP providers each have their own account terms.

## Can I add a bunch of accounts for one provider?

For multiple Codex or Claude accounts, sign them in to a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub and [connect the hub in Tess](./usage.md#connect-a-cliproxyapi-hub). You can also add separate manual provider instances when you want isolated directories or custom endpoints. [Codex accounts](./providers-codex.md#use-multiple-accounts) · [Claude accounts](./providers-claude.md#multiple-accounts-and-presets)

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Create a provider instance with its own key and endpoint in **Settings → Providers**. The subscription instance keeps its own configuration. [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers)

## Can I use local models?

Model support for coding depends on your provider. For short text tasks such as titles, you can configure a compatible local API. [Text generation models](./text-generation.md)

## Where does my code go?

Your agent sends prompts to its configured provider from the host. Clients connect to that host over LAN, Tailscale, SSH forwarding, or your HTTPS endpoint.

Tess sends no product usage events. [Data and privacy](../fork/data-and-privacy.md)

## Worktrees are eating my disk. How do I clean them up?

Use **Settings → Worktrees → Cleanup** to enable automatic cleanup or run **Delete now**. [Storage cleanup](./project-settings.md#storage-cleanup)

## Is there voice input?

Dictate on supported iOS, Android, or macOS 26 and later, or choose a paired environment from web, desktop, or mobile. [Voice input](./voice-input.md)

## Does it work on Windows, Mac, and Linux?

The source supports Windows, Mac, and Linux, including WSL for Windows agents. The fork publishes Apple Silicon desktop, Linux x86-64 desktop, and Linux x86-64 CLI builds. [Install Tess](./install.md)

## Why is my provider not showing up?

Check the provider's install, login, and executable path on the environment where it runs. Use `codex login` or `claude auth login` there if needed. For a CLI outside the server's `PATH`, set **Binary path** under **Settings → Providers**.
