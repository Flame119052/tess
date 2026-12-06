# Claude Code

Install Claude Code and run `claude auth login` on the environment that will run the agent. Enable Claude in **Settings → Providers** and refresh the provider status.

## Multiple accounts and presets

Use a separate instance and `CLAUDE_CONFIG_DIR` for each account you need to isolate. Choose the instance when you start a thread. Environment variables and the binary path are configured on that instance.

## Compact long conversations

Send `/compact` to have Claude shorten the conversation when context is getting full. The provider can also compact automatically. To preserve a constraint, include it in your next instruction.

## OpenRouter and local routers

Configure the endpoint and authentication variables on the provider instance if you route Claude through another service. That service receives the prompts. Use [secret references](./secrets.md) for credentials.
