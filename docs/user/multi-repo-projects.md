# Projects with several repositories

Use a single Tess project when a thread needs to edit several Git repositories. It can track any of these layouts.

- Repositories in one plain folder, such as `shop/api` and `shop/web`
- A repository with external siblings elsewhere on disk
- A repository whose Git submodules the thread needs to edit

The top-level project directory can be a plain folder.

## Discovery and configuration

Tess scans the project folder for repositories one level down, and another level inside non-repository directories such as `src/` or `packages/`. It picks up clones and removals and ignores worktrees of other repos. Check the result in **Settings → Projects → Repositories**.

- Track an external directory with **Add folder** under **Settings → Projects → Repositories** on web or desktop, a `.code-workspace` import on any client, or `tess project add <path> --track <folder>`. Each host can track up to 128 folders per project. Removing a tracked folder keeps its files.
- To exclude repositories on every host, list their relative paths in the project folder's `t3.json`.

```json
{
  "ignoreRepositories": ["vendor/big"]
}
```

- A new worktree checks out submodules. If that fails, run `git submodule update --init` in the thread directory. For a modified submodule, Git actions and diffs show it separately and the parent shows the new pin.

## Review, commit, and open pull requests

- Turn changes group files by repo. On desktop and web, **Uncommitted**, **Changes**, and **Commits** display the repository you select in the Diff pane. [Review turn changes](./source-control.md#review-turn-changes)
- Expand a repository in thread details on desktop or web, or use **Git controls** on mobile. Commits, pushes, and PRs belong to the selected repo. **Other repositories…** includes repos the thread has not edited.

## Worktree threads

**New worktree** creates a thread directory following the project layout. Each selected repository gets a worktree on the thread's branch.

- Use the repositories control beside the workspace picker. Before sending, Tess selects all eligible repos when there are eight or fewer, or none when there are more. A repository needs at least one commit.
- Use **Other repositories…** on web or desktop or the Git sheet on mobile to add repos to an existing thread.
- Each checkout starts from the thread's base branch if it exists there, otherwise from that repository's default branch.
- In plain project folders, files outside repos are shared as links, so an edit can affect other worktree threads.

### Custom worktree layout

Set `worktreeLayout` in the project folder's `t3.json` if you need custom per-thread build folders or submodule setup.

```json
{
  "worktreeLayout": {
    "create": "./scripts/new-workspace.sh",
    "remove": "./scripts/remove-workspace.sh"
  }
}
```

Tess runs `create` from the project folder with a ten-minute timeout, one at a time per project. It passes the following variables.

| Variable                   | Value                                         |
| -------------------------- | --------------------------------------------- |
| `T3_PROJECT_ROOT`          | The project folder.                           |
| `T3_WORKTREE_ROOT`         | Empty folder to populate for this thread.     |
| `T3_WORKTREE_PROJECT_PATH` | Target path for the project folder inside it. |
| `T3_WORKTREE_BRANCH`       | The thread's branch name.                     |
| `T3_WORKTREE_BASE`         | Base branch, or empty if none.                |
| `T3_WORKTREE_REPOSITORIES` | Selected repositories, one path per line.     |

A layout command follows these rules.

- Use `git worktree add` on `T3_WORKTREE_BRANCH`. Tess rejects clones and other branch names.
- Make `create` safe to rerun. If a folder is missing, check out the existing branch. When `create` fails, Tess rolls back the checkouts it created.
- If supplied, `remove` runs before Tess cleanup. Handle partially missing folders and remove generated files.

For example, a single repository can initialize submodules after creating its worktree.

```json
{
  "worktreeLayout": {
    "create": "(git worktree add \"$T3_WORKTREE_PROJECT_PATH\" \"$T3_WORKTREE_BRANCH\" 2>/dev/null || git worktree add -b \"$T3_WORKTREE_BRANCH\" \"$T3_WORKTREE_PROJECT_PATH\" ${T3_WORKTREE_BASE:-HEAD}) && git -C \"$T3_WORKTREE_PROJECT_PATH\" submodule update --init"
  }
}
```

#### Command approval and security

Approve the exact `create` and `remove` strings on web or desktop before they run. Manage approvals under **Settings → Projects → Worktree layout** with `terminal:operate`. Each environment stores its own approvals and clears them when the command changes.

- A command awaiting approval blocks creation from mobile, a scheduled task, or an agent.
- Agents cannot approve commands. Only **Full access** agents can trigger layout or worktree-creation setup scripts.
- An administrator can disable layouts with [`worktreeLayoutCommands`](./managed-policy.md#other-capabilities).

## Rewind and limits

- Rewind restores repositories with earlier snapshots and reports skipped repos. Plain-folder files outside repos and repos without a snapshot keep their current bytes.
- Git actions use one repository at a time. Tess reads `t3.json` at the project root. The Diff pane repository picker and plain-folder base branch field are on web and desktop.
