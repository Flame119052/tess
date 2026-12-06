# Visual replies and MCP apps

Ask an agent to render self-contained HTML, such as a chart, diagram, table, image collage, or mockup. Supported MCP apps can also display interactive views in web, desktop, and mobile threads.

## Visual replies (HTML renders)

For example, ask for a chart of the results or a collage of screenshots. The render appears above the reply, follows your light or dark theme, and runs separately from the Tess session.

- Tess embeds local images at publication so they still appear if the originals move or are deleted.
- Agents can check the visual in bundled headless Chromium. It shares its roughly 120 MB first-use download with [remote browser tabs](./remote-access.md#browser-host-setup).
- The preview allows public CDN files and blocks private or local addresses. If Clash or Mihomo fake-IP DNS breaks a CDN asset, inline it, add a `fake-ip-filter` entry, or use `redir-host` for proxy DNS.

## MCP apps

On an up-to-date server, Codex and Claude Code 2.1.301 or later can display views from servers using [MCP Apps](https://github.com/modelcontextprotocol/ext-apps). Find the view below its tool call.

- Tess asks before the view calls a write-capable tool, posts a message, opens a link on mobile, or saves a file. Leaving its own page stops the app.
- Once the turn ends, you can still view the app. Interacting requires a running agent session.
- Expand the app full screen. Use `Esc` or the corner button to return.
