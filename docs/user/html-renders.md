# Visual replies and MCP apps

Ask the agent to render a chart, diagram, or mockup in the thread. Tess displays the HTML in a sandbox and embeds referenced local images when it publishes the reply. A preview can fetch public assets. Private network resources are blocked.

Servers that support the [MCP Apps standard](https://github.com/modelcontextprotocol/ext-apps) can display an interactive view below a tool call. The agent session must be running for the view to call tools. Tess asks before an app performs a write tool call or posts to the thread.
