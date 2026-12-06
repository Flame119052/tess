# Run Tess in the background

Run `tess service install` on the host to keep the server running as a user service. Use `tess up --lan` if other devices need to connect directly. The default listener is local to the host. [Pair another device](./remote-access.md#pair-over-a-lan-or-private-network)

| Task                               | Command                  |
| ---------------------------------- | ------------------------ |
| Find the log and check the service | `tess service status`    |
| Restart the server                 | `tess service restart`   |
| Remove the service registration    | `tess service uninstall` |
| Remove the CLI installation        | `tess uninstall`         |

On Linux, systemd user lingering lets the service run after logout. On macOS and Windows, keep the session signed in. Run the service as the account that owns the project and provider logins.

## Configure the service environment

Edit `~/.t3/service.env` on the host, or use the file in your configured Tess home directory. Each line sets a literal `KEY=VALUE`. Restart the service to apply changes.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

`T3CODE_HOST` takes precedence over the LAN setting. Protect the file's permissions if it includes secrets.

## Reclaim database space

In **Settings → Maintenance**, Tess offers **Reclaim** when enough unused database space can be recovered. Expect a pause in agent work while it runs. For a CLI installation, use `tess doctor --dry-run` to check first, then `tess doctor` for interactive repairs. Leave room for the operation to copy the database.
