# Threads from older versions

On the first V2 launch with an existing V1 installation, the server copies `state.sqlite` to `statev2.sqlite` and migrates the copy. The databases are independent after that. Settings, attachments, and project files can still be shared.

The migration keeps thread details, visible messages, and supported attachments. Live provider sessions, checkpoints, pending approvals, and tool history stay outside the new conversation. Sending a prompt to a migrated thread starts a new session using a [portable handoff](./portable-handoffs.md).

## Keep a recovery copy

Before updating a legacy installation, stop the server and back up its `userdata` directory. The default path is `~/.t3/userdata`. To inspect a copied legacy transcript, open its database with `sqlite3 -readonly /path/to/copy/state.sqlite`.
