# Permission modes

Choose a thread's mode in the composer under **Permissions**. Set the default for new threads under **Settings → Threads → New threads → Permissions**. Project settings and [managed policy](./managed-policy.md#permission-modes) can constrain the available choices.

| Mode              | When you are asked                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| Supervised        | Approve commands and edits when the provider requests permission.                                   |
| Auto-accept edits | File edits can proceed automatically. Expect prompts for other actions.                             |
| Auto              | The provider reviews actions and forwards the approvals it still needs.                             |
| Full access       | Tess lets the provider act without routine approval prompts. Provider restrictions may still apply. |

Read the [provider guides](./install.md#providers) for mode support and fallbacks. Providers can allow reads even in Supervised mode. A delegated child's approval can appear in its parent thread.

Below Full access, the built-in pull request tool can ask you to approve a push that would execute local Git hooks. Declining cancels the push. Commands run directly in a shell use the provider's own approval rules.
