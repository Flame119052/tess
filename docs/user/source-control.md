# Source control

Connect GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, or Linear to work with repos, pull requests, issues, and CI in the same workspace.

## Connect an account

Install Git and authenticate on the machine that owns the project. Click **Rescan** under **Settings → Source control & issues** once the credentials are ready.

| Host                               | Setup                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub**                         | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist.                                                                                |
| **GitLab**                         | Install [GitLab CLI](https://gitlab.com/gitlab-org/cli) and run `glab auth login`.                                                                                                                                                                                                                                                                                                                                        |
| **Forgejo / Gitea**                | Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) (`fj --host https://your-server auth add-token`) or [`tea`](https://gitea.com/gitea/tea) 0.16+ (`tea login add`). Prefers `fj`, falls back to `tea` (use `tea` for subpath-hosted servers). Use full URLs when multiple servers exist.                                                                                                                   |
| **Bitbucket**                      | Save a repo/project/workspace **Access token** or **Atlassian email + API token** (with repo/PR read-write, `read:user:bitbucket`, `read:workspace:bitbucket`) in **Settings → Source control & issues → Bitbucket**, or set `T3CODE_BITBUCKET_ACCESS_TOKEN` / `T3CODE_BITBUCKET_EMAIL` + `T3CODE_BITBUCKET_API_TOKEN` in the server env (or [`service.env`](./background-service.md#configure-the-service-environment)). |
| **Azure DevOps**                   | Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), run `az extension add --name azure-devops`, then `az login`.                                                                                                                                                                                                                                                                                           |
| **GitCafe**                        | Save a token in Settings, set `CAFE_TOKEN` (+ `CAFE_HOST`), or install `@gitcafe/cli` and run `cafe auth login --host https://git.cafe/api`. Line comments are not yet supported; stack merges/updates are native.                                                                                                                                                                                                        |
| **Cursor Origin**                  | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                                                                                                             |
| **TanStack Source** (private beta) | Set `T3CODE_FEATURE_FLAGS=tanstack_source` and restart the server. Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                              |

Git clone and push still need SSH or HTTPS credentials on the host. The API token is separate.

## Start, clone, or publish a project

- From the command palette (`Cmd/Ctrl+K`) or **Add Project**, choose **New project**. Tess initializes `~/.t3/projects/<slug>` with a README, icon, and initial commit. You can also create a private GitHub remote.
- In **Add Project**, select a host or paste a Git or web URL. Enable additional hosts in **Settings → Source control & issues**. You can draft while cloning runs. If SSH authentication fails, Tess tries HTTPS. Turn on **Clone into host folders** in **Settings → Threads**, or **Source control** on mobile, for `ghq`-style `<host>/<owner>/<repo>` paths.
- For a local repository, **Publish Repository** creates the remote, sets `origin`, and pushes commits.

## Review turn changes

**Turn changes** shows that turn's edits, commits, and conflict resolutions. For changes brought in by a pull, merge, or rebase, use a branch comparison against the base.

- In the Diff pane on desktop or web, choose **Commits** to inspect up to 100 recent local commits individually.
- Local commit links follow the pull request opening preference in **Settings → Diffs**. Hold `Cmd` or `Ctrl` while clicking to open the external browser.
- In a multi-repo thread, pick a repo in the Diff pane or expand its row in thread details. [Projects with several repositories](./multi-repo-projects.md)

## Create, review, and merge pull requests

- Use the thread's Git actions to commit, push, and open a PR. In **Settings → Source control & issues → Commits & pull requests**, choose **Repository conventions** or **Custom instructions** for generated writing.
- In **Pull requests**, inspect files, comments, checks, and commits, or request reviewers. Line comment drafts stay local until submitted. If a push arrives mid-review, choose **Load new commits** before submitting or merging.
- Save the current filters and sorting in **Views → Save current view**. Views live on each device.
- Mark files viewed in **Code** to collapse them. A later push can reopen them as **Changed**. GitHub syncs this natively, and for other hosts Tess stores it on its server.
- On mobile, browse **Pull requests** across environments. Cached lists, details, guides, and diffs remain readable offline. Select **Work on PR** to start a worktree thread on that branch.
- **Quick actions & options**:
  - Enable **Remove agent credits when merging** in **Settings → Source control & issues** to strip recognized agent co-author/generated-by trailers on GitHub merge/squash commits (keeps human co-authors).
  - Hold `Shift` in the GitHub PR list (web/desktop) to drag-close multiple PRs (`Esc` cancels).
  - GitHub, GitLab, and Azure DevOps support auto-merge; GitHub also supports approving fork workflows and opening revert PRs.
  - Azure DevOps comments must be edited on the host site; Bitbucket cannot reopen declined PRs.

### Review guides (beta)

Enable **Settings → Source control & issues → Review guides** to show the **Guide** tab. **Write guide** runs Codex or Claude in a temporary read-only checkout. The guide orders its stops, flags **Look closely** sections, and groups mechanical changes at the end.

- Use **Review guide instructions** under **Settings → Source control & issues** to change ordering or emphasis. A project can override it.
- On web, select lines at a stop to comment or ask the agent about them.
- Ask an agent to write guides for several PRs. After a new push, use **Rewrite guide** from the PR's **⋯** menu.

### Pull request sharing across environments

Pull request sharing starts disabled. Under **Settings → Environments → Pull request sharing**, or **Pull request routing** on mobile, enable **Read PRs** or **Read and act** on both participating hosts. A connected environment can handle a read or action when signed into the same account on the same forge. Credentials remain on their hosts. Grant **Read and act** only to environments you control.

## Linked pull requests and watching

A thread can link several PRs, including different repositories on the same host. Creating one through Git actions, `gh pr create`, `glab mr create`, or `link_pull_request` links it. Edit links in **Linked items** or the command palette.

- The agent uses your configured account to read, open, update, comment on, or merge a PR in the repo. If the head moved since the last read, the tool refuses the merge.
- Ask the agent to watch a PR, use **Linked items**, or select the eye icon in thread details. The server checks every two minutes and wakes the agent for failed checks, passing required checks, comments or reviews from other people, conflicts, merge-queue drops, and merge or closure.
  - The thread stays in **Working** while checks run or while it waits to act before merge or closure. Auto-settlement skips it.
  - Merge, closure, Stop, settle, archive, ten consecutive comment-only wakes, or eight consecutive read failures stop the watch. The parent, rather than its subagent, owns a watch.

## GitHub stacks

Use the stack positions in **Pull requests** to navigate related GitHub PRs.

- **Merge stack** merges the current PR and open layers below it under branch rules and merge queues.
- **Rebase stack** updates remote branches bottom to top. It keeps the local checkout untouched, and it can rewrite remote history or restart checks.

## Issues

Use **Issues** in the sidebar or **Open issues** in the palette to browse, search, filter, save views, edit, comment, or transition issues for GitHub, GitLab, Azure DevOps, Forgejo, and Linear.

- Under **Settings → Source control & issues**, add a Linear key and bind teams per project. Multiple accounts are supported. The first bound team is the default for new issues created by agents.
- From an issue beside a thread, use **Link to this thread**, or ask the agent to use `link_issue`. The issue appears under **Linked items**.
- A remote client needs `source-control:write` to change issues.

## Troubleshooting

- For sign-in errors, authenticate with the forge's CLI on the host and select **Rescan**. For Bitbucket and token setups, check the stored values or server environment.
- If GitHub verification fails, install `gh` 2.81.0 or newer or enter a token in Settings.
- For Git push errors, check the host's SSH or HTTPS credentials separately from API settings.
- If a fork PR badge is missing, set branch tracking with `git branch --set-upstream-to=<remote>/<branch>`.
