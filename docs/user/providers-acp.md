# ACP providers

Use **Settings → Providers → Add provider → Show more** to add an agent from the [ACP Registry](https://agentclientprotocol.com/get-started/registry) or choose **Local ACP command**. For a local command, enter an executable and one argument per row. The server passes the arguments directly.

Registry agents install on the selected environment. Under the agent's account settings, choose a sign-in method the agent offers. You can also configure required API keys in the instance's environment. Changing a shared login stops its running threads and keeps their history.

The account's models appear in the picker after the agent reports them. Add unlisted IDs under **Custom models**. If the agent supports listing native sessions, expand the provider card, select a project, and choose **List sessions** to import its history.

## Permissions and terminals

The agent applies its own sandbox rules. When it asks Tess for permission, **Supervised** surfaces the request, **Auto-accept edits** approves edits within the thread's folders, and **Auto** and **Full access** approve requests automatically. Devin runs commands through Tess terminals. Other agents may run their own terminals and report the output.

Rewinding restores files to the checkpoint. Tess starts a new ACP session with the retained conversation when you continue.
