# Project configuration (`t3.json`) and actions

Put `t3.json` in the repository root to share setup, test, development, and cleanup actions, worktree defaults, icons, and multi-repo settings.

## Inheritance order

For each field declared by `t3.json`, Tess uses the first value that does not inherit in this order.

1. **Project override** in Settings
2. **Environment setting** in Settings
3. **`t3.json`** in the repository
4. **Built-in default**

## Schema reference

The example combines setup, preview, and cleanup actions with worktree settings.

```json
{
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "worktreeSubmodules": "top-level",
  "worktreeSparsePatternsPath": ".t3/sparse-checkout",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "icon": "build",
      "runOnSettle": true
    }
  ]
}
```

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                               |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                           |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                          |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                        |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).                                                                                                            |
| `worktreeLayout`             | Custom `{ "create": "...", "remove": "..." }` commands for multi-repo or custom worktrees (requires approval; see [Custom worktree layout](./multi-repo-projects.md#custom-worktree-layout)). |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                         |

## Project actions (`scripts`)

In **Settings → Projects → Actions**, import `t3.json` scripts or define local actions. Run one from thread details, the command palette, or a [keybinding](./keybindings.md) for `script.<id>.run`.

| Field                 | Description                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name in the actions menu.                                                                                                                                                             |
| `command`             | Shell command run in a T3 terminal at the project root.                                                                                                                                       |
| `icon`                | `"play"` (default), `"test"`, `"lint"`, `"configure"`, `"build"`, or `"debug"`.                                                                                                               |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.                                                                               |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first.                                                                  |
| `stopOnSettle`        | Stops this action's terminal and child processes when its thread settles.                                                                                                                     |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts). Settle scripts run one at a time across the server. Terminal closes on success, stays open on failure. |
| `previewUrl`          | Opens this URL in the in-app browser when the script runs (desktop only).                                                                                                                     |
| `autoOpenPreview`     | Automatically opens the browser panel at `previewUrl` on script start.                                                                                                                        |

For several repositories in one project, Tess reads the one `t3.json` in the project folder.
