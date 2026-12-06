# Kiro

Tess uses the V3 [Kiro CLI](https://kiro.dev/docs/cli/) with your account, custom agents, steering, hooks, and MCP configuration.

## Set up Kiro

1. Install on the environment using the command for that host.
   - macOS / Linux: `curl -fsSL https://cli.kiro.dev/install | bash`
   - Windows 11 (PowerShell): `irm 'https://cli.kiro.dev/install.ps1' | iex`
2. Sign in with `kiro-cli login`, or set `KIRO_API_KEY` on the instance if your plan is Kiro Pro or higher.
3. Enable **Kiro** in **Settings → Providers** and refresh. Use **Binary path** if `kiro-cli`, usually in `~/.local/bin`, is outside the server's `PATH`.

## Models and custom agents

- The catalog follows your account, with `auto` as the default unless the account or organization sets another. Where supported, pick a **Reasoning** effort.
- Choose a built-in agent such as Spec or Plan, or one from `~/.kiro/agents`, with the **Agent** selector. Refresh after changes. Project `.kiro/agents` are not listed. The thread's model takes precedence over the selected agent's `model`.

## Permission modes

- **Supervised** asks before writes and commands, turns off Autopilot, and asks you to review file changes at the end of the turn.
- **Full access** turns on Autopilot and approves tool calls.

Kiro supports the two modes above. It only offers workspace-wide **Always allow** when its approval has no one-time choice.

## Steering, forks, and compaction

- A text steer joins after the current step. Sending an image restarts the turn.
- Kiro copies its conversation up to the message you select when you fork.
- Use `/compact` to summarize manually or let Kiro compact automatically.
