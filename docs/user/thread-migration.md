# Threads from older versions

On first V2 startup, Tess copies `state.sqlite` beside it as `statev2.sqlite` and migrates the copy. V1 and V2 then keep independent histories with shared settings, attachments, and files.

## What migrates

- Tess carries over thread titles, projects, providers, models, modes, branches, worktrees, state flags, linked PRs, timestamps, visible user and assistant messages, and supported attachments. Desktop can also copy V1 prompt stashes, drafts, layout, and theme. Browser cookies and caches are excluded.
- Live provider sessions, old runs, checkpoints, diffs, tool activity, approvals, and proposed plans remain outside the migration.

## Continuing a migrated thread

Your first new prompt starts a fresh session with a [portable handoff](./portable-handoffs.md). Omitted messages are still saved and readable by the agent. For a long or critical thread, repeat constraints or start fresh with a summary.

## Keeping a recovery copy

Before a major update, stop the server and copy `userdata`, normally `~/.t3/userdata` or `<base-dir>/userdata`. The app has no command to export an entire thread.

If a transcript is missing after migration, examine the backup read-only. Keep the server pointed at the active data directory.

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```
