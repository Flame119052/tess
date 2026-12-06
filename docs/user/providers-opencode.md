# OpenCode

Install and sign in to OpenCode on the host, then enable it in **Settings → Providers**. Tess supports OpenCode 1.14.19 and newer on 1.x, and 2.0.18 and newer on 2.x. The provider card treats 1.x as limited support. OpenCode 2 uses `@opencode/cli`. Its first launch migrates the shared database, so use one major version at a time.

For a server Tess manages, leave **Server URL** empty. For a separate OpenCode server, enter its URL and password in the provider settings. When using a local OpenCode service, give Tess the exact bound host and port so it can recognize the service for updates. Updates that restart that service interrupt active turns.

Use `/compact` to shorten history. **Auto** uses **Supervised** for this provider. In restricted modes, reads of `.env` and `.env.local` require approval. Scope approvals to one action when you share a workspace. Refresh provider status after changing credentials or models.
