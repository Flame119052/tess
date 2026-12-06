# Tess command line

Run `tess --help` for commands or `tess <command> --help` for options. Get the launcher through the desktop app or the [CLI installer](./install.md#command-line).

| Command              | Use it to                                                               |
| -------------------- | ----------------------------------------------------------------------- |
| `tess [path]`        | Start a server, open the web app, and optionally open a project folder. |
| `tess serve`         | Run a foreground server without opening a browser.                      |
| `tess app [path]`    | Open the desktop app or send it a project folder.                       |
| `tess up`            | Configure a background server and remote access.                        |
| `tess status`        | Find the address and state of a server.                                 |
| `tess pair`          | Create a one-time pairing link or QR code.                              |
| `tess service`       | Install, inspect, restart, or remove the user service.                  |
| `tess update`        | Update an install made with the CLI installer.                          |
| `tess auth`          | Manage pairing codes and sessions.                                      |
| `tess environment`   | Manage links to other environments.                                     |
| `tess project`       | Manage the host's projects.                                             |
| `tess thread`        | Start, send to, or inspect threads from a script.                       |
| `tess workflow`      | Start and manage workflow runs.                                         |
| `tess policy`        | Check policy files and inspect the loaded policy.                       |
| `tess theme`         | Inspect or change the host's published theme.                           |
| `tess doctor`        | Check the database and reclaim available space.                         |
| `tess trace summary` | Summarize local trace files.                                            |
| `tess browser setup` | Prepare Linux for the host-side preview browser.                        |

Examples are in [Background service](./background-service.md), [Remote access](./remote-access.md), and [Host scripts](./outside-agents.md#host-scripts-tess-thread).
