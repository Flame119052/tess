# Codex

In **Settings → Providers**, select the environment and open Codex. Use ChatGPT sign-in to let Tess manage setup, or install the Codex CLI on the host and run `codex login`. Refresh the provider after configuring a login.

## Use multiple accounts

Add a provider instance for each account and select it in the thread. When using CLI logins, use a separate `CODEX_HOME` per account to keep credentials and settings separate.

## Work in a thread

The model picker shows the options Codex reports, including reasoning effort where supported. Codex can ask for input or permission during a turn. Manage network permissions according to the selected mode and host policy. [Permission modes](./permission-modes.md)

The OpenAI Chrome extension uses a browser connection for the Codex thread. Tess's built-in browser has a separate session. For remote pages, use a reachable URL or [forward the port](./remote-access.md#browser-on-a-remote-environment).
