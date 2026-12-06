# Muse Code

Install [Muse Code](https://dev.meta.ai/docs/muse-code) on your server. Run `muse login` as the user that runs Tess, then enable Muse under **Settings → Providers**. Refresh if you update its configuration. A ready provider card can still require you to sign in on the host.

For separate billing, set `META_API_KEY` in the instance's **Environment** settings. An inherited server key is ignored. Instances without an override share the host's Muse login.

Choose **Supervised** or **Full access** for a Muse thread. Muse loads its own skills and reports its own model catalog. A fork starts a new session with copied context. Tess can provide MCP tools to the running agent when the tool server is reachable.
