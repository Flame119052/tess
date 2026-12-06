# Outside agents

Use an MCP client to inspect or operate threads from outside Tess. Search for MCP in the command palette or open **Settings → Sharing & access** to start setup. You can copy the raw endpoint from the host's menu under **Settings → Environments**.

Configure the client's HTTP MCP connection to the host's `/mcp` endpoint. OAuth works over HTTPS or on `localhost`. A cloud client needs a public HTTPS endpoint it can reach. Approve first sign-in in an authorized browser or use a one-time pairing code.

Grant **Read only** for a client that only needs to inspect work. Higher access also allows the client to start and steer threads up to the permission mode you grant. Manage or revoke the connection in **Sharing & access**.

## Host scripts (`tess thread`)

On the server itself, use `tess thread` for local scripting. For example:

```sh
id=$(tess thread start . "Find the tests for the parser")
tess thread send "$id" "Summarize the missing cases" --wait
tess thread show "$id"
```

Use `--json` for structured output. With `--wait`, exit status 1 means the work failed or stopped. Status 2 means it is waiting for user input.
