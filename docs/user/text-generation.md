# Text generation models

Tess uses a model for thread titles, branch names, commit messages, PR titles and descriptions, and voice transcript cleanup. Select a default under **Settings → Threads → Text generation model**. Source control and Voice can use their own choice.

By default, each request starts a coding agent session. You can configure a dedicated **text generator** API for faster or less expensive requests.

## Add a text generator

On the intended environment, open **Settings → Providers → Text generators → Add generator**. API keys can use [secret references](./secrets.md).

- For **OpenAI** or **Anthropic**, supply the service's API key.
- An **OpenRouter** API key exposes that service's catalog.
- For **Custom (OpenAI-compatible)**, enter a base URL for a service such as Ollama at `http://localhost:11434/v1` or LM Studio. `localhost` means the server running the environment.

Use **Test** beside a model selector to verify the key and **Show models** to refresh the catalog. Disabling or removing a generator restores the environment's default.

## Limitations

- Set a Codex or Claude agent for review guides in **Settings → Source control & issues → Review guide model**. These use coding agents.
- A [managed policy](./managed-policy.md) that limits providers also turns off text generators.
