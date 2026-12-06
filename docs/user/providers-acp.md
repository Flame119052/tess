# ACP providers

Enable built-in providers such as Codex, Claude, Cursor, Grok, OpenCode, Pi, and Antigravity in **Settings → Providers**. For other ACP agents, select one from the [ACP Registry](https://agentclientprotocol.com/get-started/registry) or add a local ACP command.

Tess uses ACP v2 preview with agents that support it and uses v1 otherwise. Set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` on a `claude-agent-acp` instance to use v1.

## Add an agent

- Under **Settings → Providers → Add provider → Show more**, find a compatible registry agent, review its third-party source and license, choose **Add**, and sign in.
- Under **Show more → Local ACP command**, enter an executable, display name, and literal arguments, one per row. The shell does not expand arguments. For `dsh`, enter `--profile` and `acp` separately.

## Installation and updates

Tess installs the agent on its host under `<t3-home>/tools/<agent-id>/<version>/`, checking SHA-256 if supplied. It checks for updates in the background and installs them at the next provider refresh. Set **Executable override** to use a local binary.

## Sign in

Choose **Sign in** in the agent's account section and select a method if it offers more than one.

- Browser sign-in opens the authorization URL on your device. The agent stays on the host.
- Terminal sign-in opens a host terminal or shows a response field on mobile.
- Configure API variables under the instance's **Environment** settings.

The agent stores its credentials. Changing a shared login stops its active threads and keeps their history.

## Models, commands, and native sessions

- The model picker shows the agent's reported catalog and options. Put additional model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- To import existing sessions with a compatible agent, expand the provider card, pick a project, and choose **List sessions**.
- Select an ACP model under **Settings → Threads → Text generation model** to use it for titles, commits, and PR descriptions.

## Permissions and terminals

The agent's mode picker controls its own sandbox and approval rules. For approval requests it sends to Tess, the [thread permission mode](./permission-modes.md) controls the response.

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

Reads and searches proceed without approval. Devin uses Tess terminals. Other agents use their own terminals and return output and exit status.

## Checkpoints

A rollback restores workspace files. ACP agents cannot rewind their conversation, so the next turn starts a new session with the retained history.
