# Permission modes

Choose a mode in the thread's **Permissions** menu or with `mod+shift+a`. The selected mode affects when the provider asks to run a command or edit a file.

**Settings → Threads → New threads → Permissions** defaults to **Full access**. A project can override the default and a [managed policy](./managed-policy.md#permission-modes) can cap allowed modes.

| Mode                  | Behavior                                                                   |
| --------------------- | -------------------------------------------------------------------------- |
| **Supervised**        | Ask before commands and file edits.                                        |
| **Auto-accept edits** | Allow edits automatically and prompt for other actions when needed.        |
| **Auto**              | Let the provider review routine work and forward approvals it still needs. |
| **Full access**       | Allow commands and edits without routine prompts.                          |

Agents can ask questions in any mode. Subagent approvals appear with the child's name in the parent conversation so you can respond there.

## Git push hooks below Full access

An agent opening a PR below **Full access** must confirm a push that would run local hooks, including `pre-push`, `reference-transaction`, and `hook.<name>.command`. The built-in PR tool shows the branch and the hook files or commands.

- Decline to cancel the push. The prompt applies in Plan mode and has no persistent allow option.
- If a provider cannot display the prompt, its push skips the hooks and informs the agent.
- Direct `git push` and `gh pr create` commands follow the provider's shell approval policy.

## Provider differences

Providers control the details of their permission modes, and some reads can go through in **Supervised**.

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, and fx. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). In **Full access**, Claude's own settings can still require approval or block dangerous removals. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
- **Grok Build**: Restricted modes enable the SDK sandbox where supported. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- Tess answers approval requests from registry agents according to the selected mode. [ACP permissions](./providers-acp.md#permissions-and-terminals)

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
