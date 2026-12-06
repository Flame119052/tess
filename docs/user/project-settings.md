# Settings and project overrides

Device preferences, such as Appearance and Confirmations, stay with the client. Threads, Worktrees, and Source control settings live on the environment.

## Scope and inheritance

Use **Applying settings for …** at the top of desktop or web Settings, or the header filter on mobile, to select environments and a project.

- **All environments** edits connected hosts in bulk and leaves offline hosts as they are. A **Mixed** control indicates different values.
- A project selection edits that project's override and keeps the environment default. A setting without project support is read-only.
- In order, Tess checks the project override, environment value, repo's `t3.json`, and built-in default. Use **Inherit** to take the next value.
- Select the layers icon to see the source of a server setting, jump to overriding projects, or use **Reset all** to restore the environment value.
- To enable or disable a provider only in one project, select it in **Settings → Providers** first. Existing turns finish after disabling, and new ones cannot use it.

## Pin and archive projects

- Pin from **Settings → Projects** or use `mod+shift+p` on a highlighted project. Pinned projects sort first in pickers, the palette, sidebar filters, and mobile.
- Archive in **Settings → Projects**, or **Settings → Projects → Organize** on mobile. Archived projects leave the pickers, while their files, settings, and history stay available. Restore them in Settings.
- When a project spans hosts, connect every host before pinning or archiving.

## Project icons and multi-repo projects

- Under **Settings → Projects**, choose an icon, image, emoji, or monogram across all checkouts. The default is a two-character monogram or one CJK character from the name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Set worktree behavior in **Settings → Worktrees** for the environment or a project override.

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; Tess names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup under **Settings → Worktrees → Cleanup**. It starts off disabled and runs on startup, on a change, and hourly when active. Set each project's **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- Rules can use days inactive, days since settlement (`0` means the next cleanup), a merged PR including GitHub squash or rebase into the default branch, or a settled or archived thread with no commits beyond the default branch.
- Cleanup skips active sessions and shared worktrees. The default, **Uncommitted changes**, keeps tracked edits and untracked files and allows removal of ignored files such as `.env` or build output. **Any local files** also protects ignored files except `node_modules`. **Edited tracked files** only protects edits to tracked files.
- Use **Delete worktrees with deleted threads** to clean up eligible worktrees after the last associated thread is deleted.
- Inactivity and settlement can also remove [scratch folders](./thread-sidebar.md#start-without-a-project). Tess skips folders with a Git repo or enabled task. Files outside Git cannot be recovered from Git after cleanup.
- **Delete now** runs the rules and reports removed, retained, or orphaned folders. Untracked folders appear in the result without automatic removal.
- The host keeps separate retention settings for browser captures and rotated logs.

## Keep the default branch current

Turn on **Settings → Source control & issues → Automatically pull** to fast-forward clean checkouts of the default branch with a configured upstream. A local change, untracked file, unpublished commit, other branch, or missing upstream skips the pull.

## Scheduled tasks and webhooks

Open **Settings → Scheduled tasks** on web, desktop, or mobile to create and manage tasks.

- Fixed recurring times follow the environment's time zone. **Once** uses your local time zone and can run after an offline host reconnects.
- Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread also removes its tasks. Use settlement to get a thread out of the way because archiving causes scheduled runs to fail.
- From the list, edit, pause, resume, run now, or delete. Webhook tasks do not offer a manual run.

### Webhook automations

To run a task from an external service, set its schedule to **On webhook**. A public caller such as GitHub needs an HTTPS route to your host. Use **Rotate** to invalidate a URL and generate a new one.

- Reference a payload with `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values become empty text.
- Tess wraps substituted values in `<webhook-data-…>` and neutralizes `$`, `@`, and leading `/` tokens to prevent invoking skills or commands.
- In desktop or web setup, use **Require signature** for HMAC validation. GitHub uses `x-hub-signature-256`, hex encoding, `sha256=` as the prefix, the shared secret, and `application/json`.
- Write filter paths without braces. For example, set `headers.x-github-event` to `pull_request` or accept `body.action` values `opened, reopened`. Every filter must match or the delivery is **Filtered**.
- **Duplicate request key**, such as `{{headers.delivery-id}}`, ignores repeats for seven days. **Coalesce key** waits 10 to 3600 seconds (120 by default) and runs once with the latest payload. Coalesced updates above 60 per minute return HTTP 429.
- A direct webhook needs a reachable host. If the host is offline, the caller must retry.
- On web or desktop, open the task's **Deliveries** menu to inspect recent payloads and the corresponding prompts.
