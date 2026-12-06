# Keybindings

Find every command ID and its default shortcut in **Settings → Keybindings** on web and desktop. Select a command there to change its binding.

From the binding's row menu, select **Unassign** to remove it or **Reset to default** to restore the built-in binding.

Use `mod` for Command on macOS and Control on Windows or Linux.

## Common composer shortcuts

| Action                      | Default           | Notes                                                                       |
| --------------------------- | ----------------- | --------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`     | `Esc` discards. See [Voice input](./voice-input.md).                        |
| Opposite queue/steer action | `mod+Enter`       | During a turn, chooses the other follow-up action.                          |
| Start thread in background  | `mod+Alt+Enter`   | In a new thread, `mod+Enter` also sends and opens another draft.            |
| Send first queued message   | `mod+Shift+Enter` | Sends a steer during a turn or starts a turn when idle.                     |
| Pick model                  | `mod+shift+m`     | Use `mod+shift+up/down` to change providers in that picker.                 |
| Pick host / environment     | `mod+shift+h`     | Assign **Composer: Cycle Host** to change hosts without opening the picker. |
| Pick effort                 | `mod+shift+e`     | Assign **Increase/Decrease Effort** to adjust directly.                     |
| Pick permissions            | `mod+shift+a`     |                                                                             |
| Pick workspace mode         | `mod+shift+x`     | Use `mod+shift+l` to return to the last worktree.                           |
| Pick Git branch             | `mod+shift+g`     |                                                                             |

Under **Settings → Chat → Send shortcut**, choose `Enter` or `mod+Enter` for send. `Shift+Enter` inserts a newline in either case.

Use `Left` or `Shift+Tab` to reach the provider list. Use `Right` to return to search or enter the effort picker, and select with `Up`, `Down`, and `Enter`.

## Copy pull request and thread references

- Copy the open pull request URL with `mod+shift+c`. With no PR open, it copies a thread link that pastes as a chip.
- Copy just the open pull request's `#number` with `mod+shift+k`.

Change those shortcuts under **Copy Link or Thread** and **Copy Number** in **Settings → Keybindings**.

## Find

- **Current thread.** `chat.find` uses `mod+f` outside terminals and browser previews. On an up-to-date server, it searches messages and plans. Step through matches with `Enter` or `Shift+Enter` and close with `Esc`.
- **Diffs.** Use `mod+f` in a diff or the PR's **Code** tab. Matching files unfold automatically. Very large diffs may load incrementally, so the search covers the files loaded so far. This shortcut is fixed.
- **Browser page.** `preview.find` defaults to `mod+f` in a desktop browser tab. If the page captures the shortcut, open the tab's **⋮** menu. This search is available in native desktop tabs.

## Hardware keyboards on iPad and Android

- **iPad.** `Cmd+1` through `Cmd+9` open the first nine visible threads. `Cmd+K` opens the palette, where `>` filters to actions. `Cmd+Shift+H` cycles hosts for a new thread. `Return` sends, `Shift+Return` inserts a newline, and `Cmd+Return` uses the other follow-up action. Change Return under **Settings → Keyboard**.
- **Android.** The hardware keyboard uses the same composer shortcuts with Control in place of Command. Return on the software keyboard inserts a newline.

## Edit the configuration file

On the environment's machine, edit the JSON array in `~/.t3/userdata/keybindings.json`.

```json
[
  { "key": "mod+g", "command": "terminal.toggle" },
  { "key": "mod+shift+g", "command": "terminal.new", "when": "terminalFocus" }
]
```

On startup, Tess adds new defaults while keeping customized commands. It skips individual invalid rules. If it cannot parse the file, it uses the defaults.

### Rule shape and key syntax

Provide a `key` and `command` and optionally a `when` expression. To bind a project action, use `script.{id}.run`, such as `script.test.run`.

Use `+` between modifiers and a key. Accepted modifiers include `mod`, `cmd` or `meta`, `ctrl` or `control`, `alt` or `option`, and `shift`.

### When conditions

A condition can test `terminalFocus`, `terminalOpen`, `previewFocus`, `previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `isWeb`, or `isDesktop`. Unrecognized keys are false.

Use `!`, `&&`, `||`, and parentheses to combine context checks.

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

The default `isDesktop` condition on `mod+1` through `mod+9` lets the browser keep those shortcuts for tabs. To use them for threads on web, remove the condition in Settings.

## Precedence

When rules overlap, the final matching entry in `keybindings.json` takes precedence, even if it runs a different command. Put specific rules below general ones.

## Commands with special behavior

- Bind `thread.stop` to interrupt the active turn. It starts unassigned.
- Assign `thread.regenerateTitle` to regenerate the focused thread's title. It starts unassigned.
- Use `thread.undo` (`mod+z`) within five seconds to undo an unpin, settle, snooze, archive, or draft discard. It can undo consecutive actions of the same kind.
- Go back through visited pages with `navigation.back` (`mod+[`) or forward with `navigation.forward` (`mod+]`).
- Use `chat.new`, `chat.newLocal`, or `chat.newWithoutProject` (`mod+alt+n`) to start a thread with your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

## Reserved and platform shortcuts

- On desktop, `mod+w` closes the focused terminal or active right-panel tab and keeps the window open. Browsers keep `mod+w` for themselves. Set a key such as `alt+w` for `rightPanel.close` and `terminal.close` on web.
- Press `mod+shift+t` to reopen recently closed file, diff, PR, browser, or device tabs in reverse closure order. Browser tabs reopen with new sessions. Assign another key if the browser captures this one.
- Keep `!terminalFocus` on bindings that should leave terminal keystrokes alone. Inside the terminal, `sidebar.toggle` leaves `Ctrl+B` to `tmux`. `Cmd+B` still works on macOS.

## Desktop quit shortcut

In **Hold** mode, the default, hold `Cmd+Q` on macOS or `Ctrl+Q` on Windows or Linux for 1.2 seconds, or press it twice within 500 ms. Choose **Direct** or **Double press** instead under **Settings → General → Confirmations → Quit shortcut**. The application menu's Quit action exits immediately.
