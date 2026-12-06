# Text generation models

Set a model under **Settings → Threads → Text generation model** for titles and other short text tasks. Source control and voice settings can choose their own models for commit or pull request text and transcript cleanup.

To configure a dedicated API, add a generator under **Settings → Providers → Text generators** on the environment that will use it. Enter the required API key, or specify a base URL for a compatible endpoint. A `localhost` URL resolves on that environment. [Secret references](./secrets.md)

Pull request review guides use a coding agent. Configure that agent under **Settings → Source control & issues**.
