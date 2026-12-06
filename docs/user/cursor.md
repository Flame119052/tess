# Cursor

Set up Cursor on the host in **Settings → Providers → Cursor**. The host needs Node.js 22.13 or later and a paid Cursor account. Sign in from the provider card or set `CURSOR_API_KEY` for that instance. The key takes precedence over browser sign-in. Changing accounts stops the instance's running threads and keeps their history.

Cursor uses a local session. Forking a thread starts a new session with a [portable handoff](./portable-handoffs.md). Its native subagents appear as read-only children. To direct them, message the parent.

Cursor loads MCP settings from `~/.cursor/mcp.json` and plugins from `~/.cursor/plugins`. In **Full access** it also reads the project's `.cursor/mcp.json`. Run `agent mcp login <server>` from the project root for OAuth, then restart the agent session. Cursor's Windows SDK has no filesystem sandbox. **Auto-accept edits** cannot start there.
