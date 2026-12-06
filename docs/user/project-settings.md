# Settings and project overrides

Use environment settings for behavior that should apply across projects on a host. Use project settings for exceptions. Appearance and other device preferences are saved on the client.

In **Settings → Projects**, select a project to change its icon, defaults for new threads, and how it creates or cleans up worktrees. Pin a project if you want it to stay visible. Archive it to put it away without deleting the repository.

## Storage cleanup

Open **Settings → Maintenance** on the environment to review what Tess can remove. Use worktree cleanup for checkouts created by threads. For unused space held inside the database, see [Reclaim database space](./background-service.md#reclaim-database-space).

## Scheduled work

Configure project tasks for work that should run on a schedule or in response to a webhook. The environment must be running to handle the trigger. For jobs with several steps and saved run state, see [Workflows](./workflows.md).

For defaults you want to check in with the repository, see [Project configuration](./t3-json.md).
