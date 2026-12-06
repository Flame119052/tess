# Source control

Tess integrates with GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear, and Jira Cloud to clone/publish repos, review and merge pull requests, manage issues, and watch CI.

## Connect an account

Install Git and authenticate on the machine that owns the project. Click **Rescan** under **Settings → Source control & issues** once the credentials are ready.

| Host                               | Setup                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub**                         | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist.                                                                                |
| **GitLab**                         | Install [GitLab CLI](https://gitlab.com/gitlab-org/cli) and run `glab auth login`.                                                                                                                                                                                                                                                                                                                                        |
| **Forgejo / Gitea**                | Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) (`fj --host https://your-server auth add-token`) or [`gt`](https://gitea.com/gitea/cli) 2.0+ (`gt auth login --host https://your-server`; it replaces the archived `tea`, so sign in again). Prefers `fj`, falls back to `gt` (use `gt` for subpath-hosted servers). Use full URLs when multiple servers exist.                                          |
| **Bitbucket**                      | Save a repo/project/workspace **Access token** or **Atlassian email + API token** (with repo/PR read-write, `read:user:bitbucket`, `read:workspace:bitbucket`) in **Settings → Source control & issues → Bitbucket**, or set `T3CODE_BITBUCKET_ACCESS_TOKEN` / `T3CODE_BITBUCKET_EMAIL` + `T3CODE_BITBUCKET_API_TOKEN` in the server env (or [`service.env`](./background-service.md#configure-the-service-environment)). |
| **Azure DevOps**                   | Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), run `az extension add --name azure-devops`, then `az login`.                                                                                                                                                                                                                                                                                           |
| **GitCafe**                        | Save a token in Settings, set `CAFE_TOKEN` (+ `CAFE_HOST`), or install `@gitcafe/cli` and run `cafe auth login --host https://git.cafe/api`. Line comments are not yet supported; stack merges/updates are native.                                                                                                                                                                                                        |
| **Cursor Origin**                  | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                                                                                                             |
| **TanStack Source** (private beta) | Set `T3CODE_FEATURE_FLAGS=tanstack_source` and restart the server. Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                              |

Git clone and push still need SSH or HTTPS credentials on the host. The API token is separate.

> Note: With several `gt` servers and no `fj` login, `owner/repo` and newly published repositories go to `gt`'s default server (`gt config set default_host https://your-server`). With several `gt` accounts on one server, pick one with `gt auth switch <user> --host https://your-server`. If an SSH remote uses a different host name than the server's web address, run `gt config set ssh_host <ssh-host> --host https://your-server`.

## Start, clone, or publish a project

- **New project**: Run **New project** from the command palette (`Cmd/Ctrl+K`) or **Add Project** to initialize a new Git repo in `~/.tess/projects/<slug>` with a README, icon, and first commit (optionally creating a private GitHub repo).
- **Clone**: Use **Add Project** to pick a host (enable non-GitHub hosts in **Settings → Source control & issues**) or paste a Git URL or web page URL. Cloning runs in the background so you can draft your first prompt immediately; falls back to HTTPS if SSH auth fails, and to SSH if GitHub HTTPS auth fails. Enable **Clone into host folders** (**Settings → Threads**, or **Source control** on mobile) for `ghq`-style `<host>/<owner>/<repo>` paths.
- **Publish**: For a local repo without a remote, **Publish Repository** creates the remote, adds `origin`, and pushes commits.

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

Threads can link multiple PRs (even across repos on the same host). Creating a PR via Git actions, `gh pr create`, `glab mr create`, or an agent's `link_pull_request` links it automatically; manage links from **Linked items** or the command palette.
For a custom review URL, give the agent the full URL, repository path, and numeric review ID.
Without a supported hosting integration, the link is saved but its status cannot be tracked.

- The agent uses your configured account to read, open, update, comment on, or merge a PR in the repo. If the head moved since the last read, the tool refuses the merge.
- Ask the agent to watch a PR, use **Linked items**, or select the eye icon in thread details. The server checks every two minutes and wakes the agent for failed checks, passing required checks, comments or reviews from other people, conflicts, merge-queue drops, and merge or closure.
  - The thread stays in **Working** while checks run or while it waits to act before merge or closure. Auto-settlement skips it.
  - Merge, closure, Stop, settle, archive, ten consecutive comment-only wakes, or eight consecutive read failures stop the watch. The parent, rather than its subagent, owns a watch.

## GitHub stacks

Use the stack positions in **Pull requests** to navigate related GitHub PRs.

- **Merge stack** merges the current PR and open layers below it under branch rules and merge queues.
- **Rebase stack** updates remote branches bottom to top. It keeps the local checkout untouched, and it can rewrite remote history or restart checks.

## Issues

Open **Issues** from the sidebar utility row or **Open issues** in the command palette to browse, filter, search, save views, comment, edit, and transition issues across GitHub, GitLab, Azure DevOps, Forgejo, Linear, and Jira Cloud.

- **Linear**: Connect an API key in **Settings → Source control & issues** and bind one or more teams per project (supports multiple Linear accounts). Agents file new issues in the first bound team unless another is named. An issue linked by its full URL needs no binding: any thread, No project threads included, can open and change an issue from a connected workspace, as far as your Linear account allows.
- **Jira Cloud**: Connect your site (`yourteam.atlassian.net`), account email, and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) in **Settings → Source control & issues**, then bind Jira projects (supports multiple Jira sites and accounts). Issues move along their workflow's transitions; reactions and linked pull requests are not available, and new issues are filed as a Task. On a Jira Service Management issue, a comment is an **Internal note** the customer never sees unless you switch it to **Reply to customer** before sending.
- **Link to threads**: Click **Link to this thread** on an issue beside a thread (or let agents call `link_issue`) to track it in **Linked items**.
- Remote issue writes require the `source-control:write` scope.

## Troubleshooting

- For sign-in errors, authenticate with the forge's CLI on the host and select **Rescan**. For Bitbucket and token setups, check the stored values or server environment.
- If GitHub verification fails, install `gh` 2.81.0 or newer or enter a token in Settings.
- For Git push errors, check the host's SSH or HTTPS credentials separately from API settings.
- If a fork PR badge is missing, set branch tracking with `git branch --set-upstream-to=<remote>/<branch>`.
