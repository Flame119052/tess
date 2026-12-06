# Terminal

Open a terminal in a thread to run a shell on its host. Reconnecting keeps the retained scrollback.

## Choose a shell

Set `T3CODE_TERMINAL_SHELL` in the server environment to the executable name or full path for new terminals. Leave out quotes and arguments. Agent commands and setup or settle actions use their own launch settings.

For Git Bash on Windows, set this in PowerShell and quit and reopen Tess.

```powershell
[Environment]::SetEnvironmentVariable('T3CODE_TERMINAL_SHELL', 'C:\Program Files\Git\bin\bash.exe', 'User')
```

Point to `bin\bash.exe` instead of the `git-bash.exe` launcher. To restore the system default, clear the variable with `$null`.

## Scrollback and navigation

The server retains at most **5,000 lines** and **8 MiB** for each terminal.

| Action                     | macOS                              | Windows / Linux                            |
| -------------------------- | ---------------------------------- | ------------------------------------------ |
| Scroll page up/down        | `Shift+PageUp` / `Shift+PageDown`  | `Shift+PageUp` / `Shift+PageDown`          |
| Jump to start / latest     | `Cmd+Shift+Home` / `Cmd+Shift+End` | `Ctrl+Shift+Home` / `Ctrl+Shift+End`       |
| Select all retained output | `Cmd+A`                            | `Ctrl+Shift+A` (`Ctrl+A` stays shell home) |
| Next / previous terminal   | `Cmd+Shift+]` / `Cmd+Shift+[`      | `Ctrl+Alt+]` / `Ctrl+Alt+[`                |

Touch and hold the terminal on iOS or iPadOS to paste or choose **Select Text**.

## fish shell

To skip startup delays, Tess launches `fish` with `no-query-term`, which overrides universal `fish_features`. Export `fish_features` in the launch environment to preserve your flags or re-enable `query-term`.
