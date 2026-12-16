# Subagents and delegation

A thread can split research, edits, or review into parallel work across models, worktrees, and hosts. The provider can create a native subagent or the agent can ask Tess to start a child thread.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

Mention a model such as `@opus` or `@opus:opencode` in the prompt to suggest a model for delegation while keeping the current thread's selection.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline, or open **Agents**. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- On web or desktop, children open in the right panel. Open one in the main view with `Cmd` or `Ctrl`-click or middle-click. Change the default under **Settings → Chat → Open subagents and side chats in**.
- **Stop** on the parent also stops delegated work. Finish or cancel active tasks before archiving the parent.
- The parent's [permission mode](./permission-modes.md) is the ceiling on a delegated task.
- Watch a pull request from the parent thread. Child tasks cannot watch it.
- A task on a linked host uses a thread there and wakes the parent when done. Follow it read-only before pairing with the other host. [Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)
- A linked helper can reuse commits from the project's Git remote. If a branch disappeared or moved backward, Tess tries to identify a shared commit and send the missing changes. If the helper still reports a missing base, make sure the branch is available to both machines before trying again.
