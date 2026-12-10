# CLI reference (`tess`)

Use `tess` to start a server, connect to it, or manage work on the host. Run `tess --help` or `tess <command> --help` for every argument.

Get the launcher with the desktop app or follow [command-line setup](./install.md#command-line).

## Running and connecting

<<<<<<< HEAD
| Command                      | Description                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `tess [path]` / `tess start` | Serve the web app and open it in a browser, optionally in a project.                                        |
| `tess serve`                 | Serve in the foreground without a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `tess app [path]`            | Open a folder in the running desktop app.                                                                   |
| `tess up`                    | Set up a background service and choose LAN access (`--lan`, `--no-lan`, `--yes`).                           |
| `tess status`                | List the host's connection options (`--json`).                                                              |
| `tess pair`                  | Generate a pairing link or QR code (`--tailscale`, `--scope <scope>`).                                      |
=======
| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `t3 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t3 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t3 up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t3 connect`             | Manage T3 Connect (`t3 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t3 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t3 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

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

<<<<<<< HEAD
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
| `tess trace summary` | Read a summary of latency and errors from local traces (`--since 30m`, `--limit 50`).                    |
=======
| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `t3 auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `t3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `t3 policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `t3 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `t3 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `t3 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `t3 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `t3 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
