# OpenCode

Use OpenCode 1.14.19 or later on 1.x, or 2.0.18 or later on 2.x. Install and sign in on the host, then enable the provider. [Provider setup](./install.md#providers)

To use your OpenDesign Go subscription with OpenCode, add the separate [OpenDesign provider](./opendesign.md). For Nexus Auto, add the separate [Nexus provider](./nexus.md) after running `nexus opencode`.

## OpenCode 1.x vs. 2.x

Tess detects the installed version and shows 1.x as **Limited support**.

- OpenCode 2 uses `@opencode/cli`, for example `npm install -g @opencode/cli`. In-app updates stay on the installed major version.
- Run one major version at a time on a host. OpenCode 2 converts the shared database at first launch and can continue existing 1.x threads.

## Local or external server

- Leave **Server URL** blank to let Tess manage the server. It uses the password you configure, `OPENCODE_SERVER_PASSWORD`, or a generated one.
- For an external server, set both **Server URL** and its password on the provider card. Tess does not forward a local `OPENCODE_SERVER_PASSWORD`.
- For a local OpenCode background service, use the exact address and port in **Server URL**, for example `127.0.0.1` for a `0.0.0.0` listener or `[::1]` for `[::]`. Avoid the `localhost` alias here. Tess updates the CLI and restarts the local service, interrupting active turns. Configure service variables with `opencode service set env <name> <value>`. Restart other external servers yourself.

## Compaction, approvals, and catalog refresh

- Send `/compact`, or on OpenCode 2 configure `compaction` with `auto`, `buffer`, or `keep.tokens` in `opencode.json`.
- **Auto** uses **Supervised**. In restricted modes, reads of `.env` or `.env.local` ask for approval. `.env.example` is allowed. **Allow for workspace** covers all sessions in that workspace, so use **Allow once** on shared hosts. [Permission modes](./permission-modes.md)
- After auth or configuration changes, choose **Refresh provider status** on web or desktop or **Refresh models** on mobile. Local helper caches clear after 30 idle seconds. An external server may need a restart. Open the project's model picker to load project models from `opencode.json`.
