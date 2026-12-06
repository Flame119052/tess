# Grok Build

Use the [Grok Build CLI](https://x.ai/cli) in Tess with your xAI subscription or `XAI_API_KEY`.

## Set up Grok Build

1. Install `@xai-official/grok` on the environment running the agent.
2. Set up credentials on that host.
   - Run `grok login` (or `grok login --device-auth` on a headless/remote host), **or**
   - Set `XAI_API_KEY` in the Grok instance's **Environment** settings.
3. Enable **Grok Build** in **Settings → Providers** and refresh. If `grok` is outside the server's `PATH`, specify **Binary path**.

- Set a different `GROK_HOME` on each instance to isolate logins and usage.
- Use in-app updates where your install method supports them. Use the package manager for Nix and pinned installs. Tess recognizes the standalone script, Homebrew, mise, and Nix.

## Capabilities and limits

- Tess reads Grok Build's model and effort options. Enter an unlisted ID under **Custom models**.
- Use **Supervised**, **Auto**, or **Full access**. In **Auto**, Grok handles routine review and forwards other approvals. **Auto-accept edits** uses Supervised. A file approval can last for the session. Each command needs its own approval.
- Open `$` in the composer to find Grok skills.
- **Usage → Limits** needs the login from `grok login`. An API key or custom endpoint cannot report those subscription limits. Usage totals count saved completed turns.
- Grok does not offer **Edit from here** for rewind or a Plan interaction mode toggle.

## Troubleshooting

- Readiness probes can take 9 to 14 seconds in large folders. Set `T3CODE_GROK_PROBE_TIMEOUT_MS=60000` and restart if the check times out. [Provider check timeouts](./install.md#provider-check-timeouts)
