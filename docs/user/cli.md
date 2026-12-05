# CLI reference (`tess`)

The `tess` command runs and manages Tess servers, background services, remote access, threads, workflows, and diagnostics. Run `tess --help` or `tess <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/Flame119052/tess/main/scripts/install.sh | sh`, `irm https://raw.githubusercontent.com/Flame119052/tess/main/scripts/install.ps1 | iex`).

## Running and connecting

| Command                      | Description                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `tess [path]` / `tess start` | Start a foreground server and open the web app (optionally in a project directory).                          |
| `tess serve`                 | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `tess app [path]`            | Open a directory as a project/thread in the running desktop app.                                             |
| `tess up`                    | Interactive setup for LAN remote access plus background service (`--lan`, `--no-lan`, `--yes`).              |
| `tess status`                | Show how other devices can reach this host (`--json`).                                                       |
| `tess pair`                  | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                |

## Background service and updates

| Command                           | Description                                                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tess service`                    | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `tess update [version]`           | Update `tess` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                  |
| `tess install` / `tess uninstall` | Install or remove the `tess` launcher and background service (keeps `~/.t3/userdata`).                                                              |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tess thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-tess-thread). |
| `tess project`  | Manage projects on the host (e.g. `tess project add <path> --track <folder>`).                                                                                                                                  |
| `tess workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                          |

## Environments, auth, themes, and policy

| Command            | Description                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `tess environment` | Link or manage peer environments (`tess environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                 |
| `tess auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                        |
| `tess theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                       |
| `tess policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`). |

## Diagnostics and maintenance

| Command              | Description                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `tess doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                     |
| `tess browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser. |
| `tess trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                           |
