# Visual replies and MCP apps

Ask an agent to render self-contained HTML, such as a chart, diagram, table, image collage, or mockup. Supported MCP apps can also display interactive views in web, desktop, and mobile threads.

## Visual replies (HTML renders)

For example, ask for a chart of the results or a collage of screenshots. The render appears above the reply, follows your light or dark theme, and runs separately from the Tess session.

- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with Tess's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)).
- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

## MCP apps

On an up-to-date server, Codex and Claude Code 2.1.301 or later can display views from servers using [MCP Apps](https://github.com/modelcontextprotocol/ext-apps). Find the view below its tool call.

- Tess asks before the view calls a write-capable tool, posts a message, opens a link on mobile, or saves a file. Leaving its own page stops the app.
- Once the turn ends, you can still view the app. Interacting requires a running agent session.
- Expand the app full screen. Use `Esc` or the corner button to return.
