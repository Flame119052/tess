# Nexus

Tess lists the models your [Nexus](https://nexus.fireworks.ai) setup reports through OpenCode. Check the cost of your selection in Nexus. Some models may require another plan or charge a connected account.

1. On the computer that runs OpenCode, install the Nexus CLI and sign in there (**Settings → Sharing & access**, or `nexus login` in a terminal on that machine).
2. On that same computer, run `nexus opencode` once. This writes the `nexus-fireworks` route into your own OpenCode configuration. Tess never reads or copies your Nexus key.
3. In **Settings → Providers**, add and enable **Nexus** and set the OpenCode binary path if needed.
4. Start a thread and choose a model under **Nexus**. OpenCode Zen and Go have their own list under **OpenCode**.

If models are missing or unavailable, check that the Nexus CLI reports a verified browser sign-in and that OpenCode uses its current key. Refresh the provider after setup. Tess blocks requests when the CLI reports an exhausted plan, including when extra credits are available. A successful check cannot guarantee an active plan or remaining included usage. Check your billing settings in Nexus.

Allow usage access for Nexus to see per-model token counts in **Usage**. Nexus reads its own turns from OpenCode history. Allowing both providers counts each turn once. The subscription fee is optional. Disable Nexus in Providers to stop using it in Tess. The OpenCode configuration is managed separately by the Nexus CLI.
