# Codex

Run Codex with a ChatGPT plan or the CLI login already on the environment.

## Connect with ChatGPT

Connect from the welcome page or select a host in **Settings → Providers**. Tess handles the runtime and opens OpenAI sign-in.

- Open **Manage usage** for shared usage and credits.
- If a remote sign-in does not return, paste the full `localhost` redirect URL into the sign-in panel.
- For Fast or Ultrafast, [use an existing Codex login](#use-an-existing-codex-login). ChatGPT sharing does not offer these speeds.
- Disconnect to stop that login's active threads while keeping history.

## Use an existing Codex login

On the host, run `codex login`. Add an instance with **Configure manually** under **Settings → Providers**. [Provider setup](./install.md#providers)

If a readiness check times out, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` on the server and restart. [Provider check timeouts](./install.md#provider-check-timeouts)

## Use multiple accounts

Add a ChatGPT login in **Settings → Providers**, or put CLI credentials in a shadow home to use different accounts with the same threads.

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

## Features and options

- Image generation requires a compatible Codex version, model, and account. To enable it for new sessions when disabled in Codex, set `-c features.image_generation=true` in **Launch arguments**.
- Codex can ask a question while working. An answer can steer a running turn or start a fresh one. Dismiss the panel to leave it unanswered.
- Answer access requests from external apps in chat. Tools can offer one-time, session, or permanent access.
- Choose **Sign in** on the notice, approve in the browser, and paste the final redirect in **Finish sign-in**. Provider management permission is required.
- Compatible models show **Cyber Access** with **Standard** or **Daybreak**. The initial value follows `daybreak = true` in `config.toml`.
- A limit stop names the exhausted window and reset time. On workspace plans it may show a credit or spend limit issue.
- Codex's own `/feedback <description>` sends its conversation and logs to OpenAI from an existing Codex thread.

## OpenAI Chrome extension

The [OpenAI Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) needs a browser connection to use your signed-in Chrome profile. For remote pages, forward the host port or use a reachable URL. Tess's preview browser has a separate session.
