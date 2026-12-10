# fx

Use the [fx](https://fx.sh) login and backends on the host. Tess supports fx 0.0.13 or later. Newer fx releases require at least macOS 15 when run on a Mac.

## Set up and update

1. Install fx on the computer that runs the agent.
   ```bash
   curl -fsSL https://fx.sh/setup.sh | bash
   ```
2. Sign in there with `fx login`.
3. Enable **fx** in **Settings → Providers** and refresh. Set **Binary path** if the host cannot find `fx` on `PATH`.

Instances on the same machine use that host's shared fx login.

- Use **Update now** for standalone installs using `fx upgrade` or Homebrew's `fx-agent`. Update mise, MacPorts, Nix, and developer builds using the original install method.

## Backends, models, skills, and MCP

<<<<<<< HEAD
- Pick the Vercel AI Gateway, Codex, Grok, or a compatible custom backend from the model picker's headings. This changes the thread and keeps the terminal's `fx provider` default. Signed-out backends show how to log in, for example `fx login grok`.
- **Default** uses the model set in fx for that project folder. **Effort** starts at Medium.
- To invoke an fx skill, type `$`. Tess groups names case-insensitively, so type the exact case if two differ only in capitalization. fx reads MCP from `~/.fx/mcp.json`.
=======
- **Backends**: fx supports Vercel AI Gateway, Google, Codex, Grok, and custom OpenAI-compatible endpoints. Each backend appears under its own heading in the model picker; switching backends applies per thread without changing your terminal's `fx provider` default. Signed-out backends show their login command (e.g. `fx login grok`).
- **Default model & effort**: **Default** uses fx's configured default for that project folder. **Effort** defaults to Medium.
- **Skills & MCP**: Type `$` to invoke skills discovered by fx (case-insensitive deduplication; type exact case if two skills differ only in casing). MCP servers load from `~/.fx/mcp.json`.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Permission modes and steering

| Mode            | Behavior                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------- |
| **Supervised**  | Asks before edits and commands; reads proceed without asking.                                |
| **Auto**        | Handles routine actions automatically; forwards remaining prompts to you.                    |
| **Full access** | Runs all actions without asking (requires **fx 0.0.14+**; refresh provider after upgrading). |

- **Auto-accept edits** uses Supervised. Changing the mode reloads the session.
- On fx 0.0.14 or later, selecting a mode also sets fx's saved default.
- Steering interrupts the active turn and handles the new message in the same session.

## Sub-agents and limitations

- Open a child thread for the sub-agent's task and summarized response. fx omits individual steps and forwards no child approval prompts. **Auto** or **Full access** can let sub-agents proceed without waiting.
- Choose another provider to generate titles, branches, commit messages, or PR descriptions. fx does not support Tess's text generator or **Auto-accept edits**.
