# Outside agents

Allow a terminal agent, ChatGPT, or another OAuth-capable MCP client to inspect projects and threads, start or send to threads, and follow events on your Tess host.

## Quick setup

Search for MCP from the command palette (`Cmd/Ctrl+K`) or use **Settings → Sharing & access**, then choose the client and follow setup.

- To reach Tess from a hosted assistant, give it a public HTTPS route you operate.
- To reach peer hosts from the same connection, enable **Settings → Labs → Linked environments** and [link them](./remote-access.md#link-another-environment).
- Use **Copy MCP URL** in the host's menu under **Settings → Environments** to get `https://<environment-address>/mcp`. OAuth needs HTTPS or `localhost`. A plain HTTP LAN or Tailscale address cannot complete it.

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http tess https://<environment-address>/mcp
  claude mcp login tess   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add tess --url https://<environment-address>/mcp
  codex mcp login tess    # add --no-browser on headless hosts
  ```
- For ChatGPT or another OAuth client, add `https://<environment-address>/mcp` as a remote MCP server and select OAuth. Leave client ID and secret empty.

## Approve access and permissions

Approve the first connection's sign-in page in an authorized browser or enter a one-time code from **Settings → Sharing & access** or `tess auth pairing create`.

- Grant **Read only** to inspect projects, threads, providers, and models.
- From **Supervised** to **Full access**, the client can also start, message, or stop threads up to the mode you grant. To manage [workflow runs](./workflows.md) or use approval-skipping modes, grant Full access or your policy's maximum.
- Sign-ins last 30 days. Revoke them from **Settings → Sharing & access**.

## Available tools and limits

A running Tess thread is required to call `delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, or `t3_worktree_handoff`.

- Start a thread with `t3_thread_launch`. Follow it with `t3_thread_wait` or `t3_thread_read`.
- Identify work with an explicit `projectId` or `threadId`. To list across projects, set `allProjects: true` on `t3_thread_list`.
- Use MCP Events (`io.modelcontextprotocol/events`) to poll, stream, or receive turn, approval, PR watch, and workflow events via HTTPS webhook. A subscription lasts at most an hour and keeps the newest 1,000 milestones in memory. To test local callbacks, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`tess thread`)

For a script running on the host, use `tess thread` directly without OAuth.

```sh
id=$(tess thread start . "Find why the tests are slow")
tess thread send "$id" "Now fix it" --wait
tess thread show "$id"
tess thread configure "$id" --provider codex --model gpt-5.5
tess thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `tess thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- `tess thread list` shows a thread that asked a question as `needs input`. `tess thread send` answers that question instead of queuing a new turn.
