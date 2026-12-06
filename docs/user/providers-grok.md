# Grok Build

Install the [Grok Build CLI](https://x.ai/cli) on the host. Run `grok login`, or use `grok login --device-auth` on a headless host. You can instead set `XAI_API_KEY` in the instance's environment. Enable **Grok Build** in **Settings → Providers** and refresh its status.

Set a distinct `GROK_HOME` for each login you want to keep separate. The subscription limits view uses the account from `grok login`. An API key or custom endpoint does not supply those limits.

Grok offers **Supervised**, **Auto**, and **Full access**. Selecting **Auto-accept edits** uses **Supervised**. Its skills appear under `$` in the composer. The runtime does not expose conversation rewind or Tess's Plan toggle. If status checks time out, increase `T3CODE_GROK_PROBE_TIMEOUT_MS`. [Provider check timeouts](./install.md#provider-check-timeouts)
