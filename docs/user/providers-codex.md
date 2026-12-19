# Codex

Tess runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex → Sign in to Codex** in **Settings → Providers**. Tess installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and Tess updates.
- **Another device**: Tess shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Pick **API key** as the sign-in method and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, add a Codex instance with **Configure manually**. See [provider setup](./install.md#providers).

If a readiness check times out, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` on the server and restart. [Provider check timeouts](./install.md#provider-check-timeouts)

## Use multiple accounts

For extra Codex accounts, use a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub and choose **Connect a hub** in **Settings → Providers → Add provider → Codex**. Once the hub is connected, **Add Codex account** under **External usage sources** signs another account in to it (see [Connect a CLIProxyAPI hub](./usage.md#connect-a-cliproxyapi-hub)).

If you prefer separate manual CLI logins with a **shadow home** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | _(leave empty)_     |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its CODEX_HOME path and Shadow home path fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **CODEX_HOME path**. Keep the shadow directory fresh—don't copy your full Codex home into it.
- The shadow account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **CODEX_HOME path** (no shadow home) if you want completely isolated sessions.

To change accounts mid-thread, pick a compatible Codex instance with the same **CODEX_HOME path**.

## Connect a ChatGPT account

Tess can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. Connections you made earlier keep working as before.

- **Usage limits**: Tess cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in Tess.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Disconnecting stops running threads while preserving history.

## Features and options

- Image generation requires a compatible Codex version, model, and account. To enable it for new sessions when disabled in Codex, set `-c features.image_generation=true` in **Launch arguments**.
- Codex can ask a question while working. An answer can steer a running turn or start a fresh one. Dismiss the panel to leave it unanswered.
- Answer access requests from external apps in chat. Tools can offer one-time, session, or permanent access.
- Open **Settings → Tools**, choose **Sign in** next to the server, approve in the browser, and paste the final redirect in **Finish sign-in**. Provider management permission is required.
- Compatible models show **Cyber Access** with **Standard** or **Daybreak**. The initial value follows `daybreak = true` in `config.toml`.
- A limit stop names the exhausted window and reset time. On workspace plans it may show a credit or spend limit issue.
- Codex's own `/feedback <description>` sends its conversation and logs to OpenAI from an existing Codex thread.

## OpenAI Chrome extension

The [OpenAI Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) needs a browser connection to use your signed-in Chrome profile. For remote pages, forward the host port or use a reachable URL. Tess's preview browser has a separate session.
