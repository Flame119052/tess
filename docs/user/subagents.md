# Subagents and delegation

Open a subagent card or the thread's **Agents** view to follow a child task. Provider-native subagents report activity through their parent, so send them instructions in the parent conversation.

Tess can also delegate through `delegate_task`. Those children have their own composer and can use a different provider or worktree. They inherit an upper bound on permissions from the parent. Handle an approval in the child when the parent surfaces it.

Stopping the parent stops its delegated children. Wait for the children to finish or cancel them before archiving the parent. See [Linked environments](./remote-access.md#link-another-environment) to delegate on another host.
