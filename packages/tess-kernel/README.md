# Tess kernel

Tess keeps its own SQLite database in the server's configured state directory. It does not migrate `statev2`. The MCP tools are off unless the server starts with `T3_TESS_RETENTION_OK`, a JSON array of exact `[providerInstanceId, model]` pairs approved by the owner. For example, `[["private-local","local-model"]]` trusts that particular configuration, not every model from that provider. Restart after changing the policy.

Only a live, local, non-delegated thread on the allowlist can call these tools. Its project and provenance come from the authenticated caller, not tool arguments. No tool can approve a preference proposal. The owner capability belongs to the host; an owner UI and identity verification are separate integrations.

Forgetting erases the selected records from Tess's database, search index and WAL. It does not erase copies held by providers, chat transcripts, filesystem snapshots or backups. The audit chain contains no memory text. Comparing it with an independently retained head hash can also detect a truncated chain.

`ContextAssembler` pins one session's identity and preferences. Rebuild it for a new genome generation. Its token ceilings use a conservative UTF-8 byte bound rather than assuming a fixed characters-per-token ratio. The fleet helper accepts entries from multiple hosts; the MCP adapter reports only its own host's active project threads.
