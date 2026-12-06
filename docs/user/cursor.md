# Cursor

Tess runs Cursor's local agent with your Cursor login or `CURSOR_API_KEY`.

## Prerequisites and sign-in

- **Node.js 22.13+** on the environment's machine.
- A **paid Cursor plan** via browser sign-in or `CURSOR_API_KEY`.
- Choose **Sign in** under **Settings → Providers → Cursor**. You can sign in for remote environments and configured mobile instances too.

Tess stores an instance's login separately from the Cursor editor or CLI. `CURSOR_API_KEY` takes precedence over browser sign-in. Changing accounts or signing out stops that instance's running threads while keeping their history. Delete a key in Cursor's dashboard to revoke it early.

## Capabilities and limits

- Cursor streams text, reasoning, plans, and tool calls, and accepts images and text steering. Attachments or mode changes in a steer restart the run. **Edit from here** can rewind to a checkpoint. At the first message, rewind starts a new session.
- Follow Cursor `task` subagents in read-only child threads. Use the parent to send instructions.
- When you fork, Tess uses a [portable handoff](./portable-handoffs.md) to start a fresh Cursor session.
- Cursor runs in the Tess workspace. Cloud agents are unavailable here.
- Restricted modes enable Cursor's sandbox where available. **Full access** turns it off. On Windows the SDK has no filesystem isolation. **Auto** and **Supervised** run with Cursor Auto-review enabled, and **Auto-accept edits** cannot start there.

## MCP servers and plugins

Cursor reads `~/.cursor/mcp.json` and `~/.cursor/plugins`. **Full access** also loads the project's `.cursor/mcp.json`.

Before starting a session, sign in to any OAuth MCP servers from the project root.

```bash
agent mcp login <server>
```

After changing plugins, skills, or MCP sign-ins, choose **Restart agent session** in the command palette.
