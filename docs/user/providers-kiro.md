# Kiro

Install the [Kiro CLI](https://kiro.dev/docs/cli/) with the V3 engine on the host. Run `kiro-cli login`, enable Kiro under **Settings → Providers**, and refresh. Set **Binary path** when the executable is outside the server's PATH.

The model picker uses the signed-in account's catalog. Use the adjacent agent selector to pick a built-in agent or one from `~/.kiro/agents`. Refresh after changing that directory. The model selected for the thread takes precedence over an agent's configured model.

## Permission modes

**Supervised** asks about commands and writes, turns off Autopilot, and leaves file changes for you to review. **Full access** allows tool calls automatically with Autopilot on. Kiro exposes these two permission modes.

Text steering follows the current step. An image follow-up restarts the turn. Forking uses Kiro's conversation copy, and `/compact` shortens history in the current session.
