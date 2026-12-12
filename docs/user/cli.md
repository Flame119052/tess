# CLI reference (`tess`)

Use `tess` to start a server, connect to it, or manage work on the host. Run `tess --help` or `tess <command> --help` for every argument.

Get the launcher with the desktop app or follow [command-line setup](./install.md#command-line).

## Running and connecting

| Command                      | Description                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `tess [path]` / `tess start` | Serve the web app and open it in a browser, optionally in a project.                                        |
| `tess serve`                 | Serve in the foreground without a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `tess app [path]`            | Open a folder in the running desktop app.                                                                   |
| `tess up`                    | Set up a background service and choose LAN access (`--lan`, `--no-lan`, `--yes`).                           |
| `tess status`                | List the host's connection options (`--json`).                                                              |
| `tess pair`                  | Generate a pairing link or QR code (`--tailscale`, `--scope <scope>`).                                      |

## Background service and updates

| Command                           | Description                                                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tess service`                    | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `tess update [version]`           | Update `tess` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                  |
| `tess install` / `tess uninstall` | Install or remove the `tess` launcher and background service (keeps `~/.t3/userdata`).                                                              |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tess thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-tess-thread). |
| `tess project`  | Manage projects on the host (e.g. `tess project add <path> --track <folder>`).                                                                                                                                               |
| `tess workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                       |

## Environments, auth, themes, and policy

| Command            | Description                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tess environment` | Name this environment on every device (`tess environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `tess auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                                                                      |
| `tess theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                     |
| `tess policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                               |

## Diagnostics and maintenance

| Command              | Description                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `tess doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                     |
| `tess browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser. |
| `tess trace summary` | Read a summary of latency and errors from local traces (`--since 30m`, `--limit 50`).                    |
