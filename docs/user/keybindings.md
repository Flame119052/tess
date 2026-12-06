# Keybindings

Open **Settings → Keybindings** on web or desktop to find a command and change its shortcut. From a command's menu, choose **Unassign** to free its key or **Reset to default** to restore it. The `mod` modifier means Command on macOS and Control elsewhere.

| Shortcut      | Action                                                         |
| ------------- | -------------------------------------------------------------- |
| `mod+shift+d` | Start or finish dictation.                                     |
| `mod+Enter`   | Choose the opposite queue or steer behavior while a turn runs. |
| `mod+shift+a` | Pick a permission mode.                                        |
| `mod+shift+m` | Pick a model.                                                  |
| `mod+shift+h` | Pick a host.                                                   |
| `mod+f`       | Find in the focused thread, diff, or desktop browser tab.      |

**Settings → Chat → Send shortcut** controls how Enter sends a message. Shift+Enter inserts a newline.

## Edit the configuration file

The environment stores the rules in `~/.t3/userdata/keybindings.json`. Define a key and command for each binding. Use an optional `when` expression to limit it to a context. The last matching rule wins.

```json
[{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }]
```

Find command IDs in **Settings → Keybindings**. Project actions use `script.<id>.run`. See [Keyboard focus](./keyboard-focus.md) for moving between workspace areas.
