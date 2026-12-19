# Claude

Tess drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. Tess installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. Tess never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into Tess.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Multiple accounts and presets

For extra Claude accounts, sign them in to a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub and choose **Connect a hub** in **Settings → Providers → Add provider → Claude** (see [Connect a CLIProxyAPI hub](./usage.md#connect-a-cliproxyapi-hub)).

For separate manual logins or router presets, use a different `CLAUDE_CONFIG_DIR` for each instance:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another instance under **Settings → Providers** or **Add Claude account** on mobile. Set **CLAUDE_CONFIG_DIR path** to `~/.claude_personal`, or leave it empty for the default. Keep the same `HOME` so Claude can still find system keychain paths.

- To switch instances in an existing thread, both must use the same config directory.
- Enter endpoint overrides and keys in **Environment variables**. Use **Launch arguments** for CLI flags.
- `--settings` and `--append-system-prompt-file` expand `~` to the host's home. Other relative paths start in the thread's workspace.

## Compact long conversations

- Set **Auto-compact after** to `100000` through `1000000` tokens in the instance to summarize earlier at the same context window size.
- Use `/compact` to summarize a thread now.
- For idle threads over 200k tokens, use **Settings → Providers → Advanced → Compact idle threads**. Set a per-instance override if needed.
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.
  - **Scheduled tasks**: A task that continues the same thread sends `/compact` right after its run when its next run comes after the cache expires. **Never** turns this off.

## Steering, usage limits, and tasks

- A steer waits for Claude's current tool calls. If Claude exits or drops it, it queues for the next turn.
- A limit hit shows the affected window and reset time. Let Claude hold the turn until reset, or stop and resume later.
- Set `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Environment → Variables** to show task list progress on desktop and web.
- **Auto** uses Claude Code's native mode unless its managed, user, or project settings set `disableAutoMode`. [Permission modes](./permission-modes.md)

## Skills and MCP sign-in

- Type `$` for skills from `<CLAUDE_CONFIG_DIR>/skills`, project `.claude/skills`, or enabled plugins such as `plugin:review`. A config-directory skill wins a name collision. Send `disable-model-invocation` skills one per message.
- Open **Settings → Tools**, choose **Sign in** next to the server, approve in the browser, and paste the last redirect URL into **Finish sign-in**. Connectors added through `claude.ai` sign in there.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses Tess's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- Tess looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If Tess does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops Tess from turning it on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide when it asks first.

## OpenRouter and local routers

Point a separate Claude instance at a directory such as `~/.claude_openrouter`. If there is a saved Anthropic login there, run `/logout` before setting the **Environment variables**.

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Use **Add custom model** to enter unlisted IDs. See the [OpenRouter guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.
