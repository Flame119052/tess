# Configure a project with `t3.json`

Add `t3.json` at the root of a project to share actions and worktree defaults. In a multi-repo project, use the project folder's file. Tess chooses a project override first, then the environment setting, then the checked-in value, then the built-in default.

```json
{
  "defaultThreadEnvMode": "worktree",
  "ignoreRepositories": ["vendor/example"],
  "scripts": [
    {
      "name": "Install dependencies",
      "command": "pnpm install",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Start development server",
      "command": "pnpm dev",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    }
  ]
}
```

## Worktree settings

- `defaultThreadEnvMode` sets the default to `local` or `worktree`.
- `worktreeSubmodules` accepts `recursive`, `top-level`, or `none`.
- `worktreeSparsePatternsPath` points to a Git sparse-checkout pattern file relative to the repository.
- `ignoreRepositories` excludes paths from project discovery.
- `worktreeLayout` defines commands for [a custom layout](./multi-repo-projects.md#custom-worktree-layout).
- `iconPath` points to a workspace-relative icon.

## Project actions

Import the file's scripts in **Settings → Projects → Actions**. Find the action in the command palette, the thread details panel, or bind `script.<id>.run` under [Keybindings](./keybindings.md).

Use `runOnWorktreeCreate` for setup. Set `async` to false if the new agent must wait for setup. Run a cleanup action with `runOnSettle` in a worktree, or set `stopOnSettle` on an action whose process should stop with its thread. Use `previewUrl` and `autoOpenPreview` to open a local preview when a desktop action starts.
