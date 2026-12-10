# Outside agents

Allow a terminal agent, ChatGPT, or another OAuth-capable MCP client to inspect projects and threads, start or send to threads, and follow events on your Tess host.

## Quick setup

Search for MCP from the command palette (`Cmd/Ctrl+K`) or use **Settings → Sharing & access**, then choose the client and follow setup.

<<<<<<< HEAD
- To reach Tess from a hosted assistant, give it a public HTTPS route you operate.
- To reach peer hosts from the same connection, enable **Settings → Labs → Linked environments** and [link them](./remote-access.md#link-another-environment).
- Use **Copy MCP URL** in the host's menu under **Settings → Environments** to get `https://<environment-address>/mcp`. OAuth needs HTTPS or `localhost`. A plain HTTP LAN or Tailscale address cannot complete it.
=======
- Cloud assistants (like ChatGPT or Claude) require **T3 Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T3 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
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
tess thread list
```

<<<<<<< HEAD
- Choose a base with `--worktree <base-branch>`, use `--title` or `--generate-title`, and select `--provider <id> --model <slug>` or `--option id=value`. For example, `reasoningEffort=high` sets Codex effort and `effort=high` sets Claude effort. Use `-` to read the prompt from stdin.
- With `--wait` the command prints the reply. Status `1` means failure or stop, and `2` means it needs user input. Add `--json` for structured output with the thread ID.
=======
- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread list` shows a thread that asked a question as `needs input`. `t3 thread send` answers that question instead of queuing a new turn.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
