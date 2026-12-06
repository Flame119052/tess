# Source control

Install Git on the computer that runs the project. Sign in to your code host on that computer and rescan under **Settings → Source control & issues**. The available actions depend on the repository's remote and the connected account.

## Review turn changes

Open the thread's Diff pane and select **Turn changes** to see what the agent changed during a particular turn. Switch to **Uncommitted** for working-tree edits or **Changes** to compare against the base branch. Pick a repository in a [multi-repo project](./multi-repo-projects.md). [Workspace files and comments](./diffs.md)

## Work with pull requests

Open a PR from the thread's source-control actions or paste its link to bring it into the thread. Review the changes in the PR view and check its CI status before merging. On supported hosts, you can mark files as viewed or add a review comment to specific lines.

Link a PR to a thread to keep it with that task. When you ask an agent to watch a PR, the watch arms on the current head so the thread can react to incoming checks or reviews. It does not replace the merge rules on the code host.
