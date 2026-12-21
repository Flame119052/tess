# Nexus

Tess lists the models your [Nexus](https://nexus.fireworks.ai) setup reports through OpenCode. Check the cost of your selection in Nexus. Some models may require another plan or charge a connected account.

1. On the computer that runs OpenCode, install the Nexus CLI and sign in there (**Settings → Sharing & access**, or `nexus login` in a terminal on that machine).
2. On that same computer, run `nexus opencode` once. This writes the `nexus-fireworks` route into your own OpenCode configuration. Tess never reads or copies your Nexus key.
3. In **Settings → Sharing & access**, refresh the selected machine and choose **Enable Nexus**. You can also add Nexus under **Settings → Providers** and set the OpenCode binary path there.
4. Start a thread and choose a model under **Nexus**. OpenCode Zen and Go have their own list under **OpenCode**.

On linked machines, sync can set up the Nexus provider and install OpenCode. Each machine still needs its own Nexus CLI, sign-in and OpenCode connection. Existing local account settings stay in place.

If models are missing or unavailable, check that the Nexus CLI reports a verified browser sign-in and that OpenCode uses its current key. Refresh the provider after setup. Tess blocks requests when the CLI reports an exhausted plan, including when extra credits are available. A successful check cannot guarantee an active plan or remaining included usage. Check your billing settings in Nexus.

Allow usage access for Nexus to see per-model token counts in **Usage**. Nexus reads its own turns from OpenCode history. Tess also shows monthly and session limits when the Nexus CLI reports them. Allowing both providers counts each turn once. The subscription fee is optional. Disable Nexus in Providers to stop using it in Tess. The OpenCode configuration is managed separately by the Nexus CLI.

## Check or change routing

Open **Settings → Sharing & access** on the selected machine and refresh Nexus. A signed-in account can still have a disconnected OpenCode setup, an outdated key, regional restrictions or an exhausted allowance.

In desktop or web chat, choose **Nexus** beside a Nexus model to check routing, view Auto settings, connect OpenCode, set the selected model or restore previous settings. Review the command first. **Run in new terminal** uses the terminal's Nexus account on the project machine. Connecting, changing the model and restoring settings affect OpenCode outside Tess too. Refresh after a change.

This shortcut is available for standard installations on Mac and Linux project hosts with provider management and terminal access. The OpenCode binary setting does not select the Nexus CLI. The terminal uses `nexus` on its PATH. If you use a custom environment, run `nexus opencode status` in that environment. Use `nexus opencode off` to restore the previous OpenCode configuration.
