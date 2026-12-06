# Run Tess in the background

Set up a user service so the host stays reachable after you close the terminal. Tess supports Linux, macOS, and Windows service managers.

## Manage the service

[Install the launcher](./install.md#command-line), then use these commands on the host.

| Task                                    | Command                                                     |
| --------------------------------------- | ----------------------------------------------------------- |
| Set up access from other devices        | `tess up`                                                   |
| Check how other devices reach it        | `tess status`                                               |
| Install and start (or repair)           | `tess service install`                                      |
| Check status and log path               | `tess service status`                                       |
| Update to a newer release               | `tess update`                                               |
| Restart                                 | `tess service restart`                                      |
| Stop and remove from startup            | `tess service uninstall`                                    |
| Remove service, launcher, and downloads | `tess uninstall` (keeps `~/.t3/userdata` and `service.env`) |

- To issue a pairing code, run `tess pair` or `tess up` on the host. Codes stay out of the service log.
- `tess update` asks before restarting. Use `--yes` in unattended scripts, give an exact version such as `tess update 0.0.42` to pin it, use `--channel nightly` for Nightly, or pass `--allow-downgrade` for an older compatible version.

## Local network access

The listener defaults to localhost. Run `tess up --lan` to set `T3CODE_LAN=true` in `service.env` and accept connections from LAN or Tailscale. Pairing still controls access. Use `tess up --no-lan` to turn it off. An explicit `T3CODE_HOST` takes precedence.

## Configure the service environment

Put literal `KEY=VALUE` settings in `service.env` under the server's data directory, normally `~/.t3/service.env`. Quote values containing spaces or `#`. There is no shell expansion. Installer and upgrade runs preserve the file.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- Set `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` outside this file.
- Apply changes with `tess service restart`. If the file holds secrets, set `chmod 600 ~/.t3/service.env`.

## Platform support

- **Linux.** Enable lingering for the systemd user service to start at boot and keep running after logout.
- **macOS.** The service runs from login to logout. Keep the Mac awake and signed in. If access to Desktop, Documents, or Downloads fails, grant Full Disk Access to the launcher path configured in the service's `~/Library/LaunchAgents` plist.
- **Windows.** Task Scheduler runs `t3code-<domain>-<user>` without a window and restarts it if it exits. Lock the screen and stay signed in for unattended work.

## Keep the server responsive under memory pressure (Linux)

Linux runs agents at lower priority than the server. For protection against the system killing the server under memory pressure, run this as your normal user.

```sh
tess service protect
```

Review the proposed changes and confirm `sudo` if you choose to apply them. The command can also protect Tailscale and SSH. Restart the service to activate protection. Use `tess service protect --undo` to revert it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where T3 Code keeps its data and
worktrees), or **Machine overloaded** (work waiting for a CPU or for the disk).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older T3
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Use `tess service status` on the host to find health checks and the log path.

| Status                                 | Fix                                                                                                                                                       |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Run the service as your normal user. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                                     |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                          |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status t3code.service`, then run `tess service install`.                                                              |
| `restart-pending`                      | Run `tess service restart` to switch to the newly installed version.                                                                                      |

If a paired client cannot connect, check the saved route and test LAN or Tailscale access.

## Reclaim database space

Tess prunes internal history while keeping conversations. A database with at least 1 GiB of unused space can show **Reclaim** under **Settings → Maintenance**. Repair pauses the server and agents.

Stop a manually started server or desktop app before running the following on the CLI host.

```sh
tess doctor          # Interactive repair (auto-stops/restarts a background service)
tess doctor --dry-run
tess doctor --fix    # Non-interactive recommended repairs
```

- Leave roughly twice the active data size free beside the database and in `TMPDIR` or `/var/tmp`. A large repair can take over an hour.
- `tess doctor` offers to remove a pre-0.1.0 `state.sqlite` backup only if the new database contains every active project and thread. `--fix` keeps that backup.
