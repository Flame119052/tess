# Projects with several repositories

Open a folder that contains your related repositories as one project. Review the repositories Tess found under **Settings → Projects → Repositories**. A thread can use the project folder and its tracked checkouts.

When reviewing a diff or opening a pull request, select the repository that owns the change. For an isolated thread, use a worktree and review the layout before the agent starts editing.

## Custom worktree layout

Define layout commands in the project's [`t3.json`](./t3-json.md) if the checkouts need a particular structure. Provide a `create` command and, if cleanup needs it, a `remove` command that handles partially missing paths.

Tess asks you to approve the exact commands on web or desktop before running them. Manage approval in **Settings → Projects → Worktree layout**. Changing a command invalidates its previous approval on that environment.
