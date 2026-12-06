# fx

Install [fx](https://fx.sh) on the host and run `fx login`. Enable it under **Settings → Providers** and refresh. All instances on that host share the fx login. Use **Update now** for a recognized standalone or Homebrew install, or update through the tool that installed it.

Pick a model from the backend's section in the model picker. Switching backends applies to the thread. fx reads MCP servers from `~/.fx/mcp.json` and exposes its skills under `$`.

Use **Supervised** to approve edits and commands or **Auto** to let fx handle routine approvals. **Full access** requires fx 0.0.14 or later. **Auto-accept edits** uses **Supervised**. fx shows child task summaries but does not forward their approval prompts. Choose a different provider for background text generation.
