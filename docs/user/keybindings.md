# Keybindings

Find every command ID and its default shortcut in **Settings → Keybindings** on web and desktop. Select a command there to change its binding.

From the binding's row menu, select **Unassign** to remove it or **Reset to default** to restore the built-in binding.

Use `mod` for Command on macOS and Control on Windows or Linux.

## Common composer shortcuts

| Action                      | Default         | Notes                                                                                                                                    |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`   | `Esc` discards. See [Voice input](./voice-input.md).                                                                                     |
| Opposite queue/steer action | `mod+Enter`     | Uses the non-default follow-up behavior while a turn runs.                                                                               |
| Start thread in background  | `mod+Alt+Enter` | Also `mod+Enter` in a new thread; opens a fresh draft immediately.                                                                       |
| Send and go to next thread  | `mod+Enter`     | In an idle thread. Add `Shift` if sending needs `mod+Enter`.                                                                             |
| Send first queued message   | `Ctrl+Enter`    | Empty or unfocused composer on Windows/Linux; `mod+Shift+Enter` also works while typing. Steers if running, or starts a turn if stopped. |
| Pick model                  | `mod+shift+m`   | `mod+shift+up/down` switches providers inside the picker.                                                                                |
| Pick host / environment     | `mod+shift+h`   | Bind **Composer: Cycle Host** to step without a menu.                                                                                    |
| Pick effort                 | `mod+shift+e`   | Bind **Increase/Decrease Effort** to step without a menu.                                                                                |
| Pick permissions            | `mod+shift+a`   |                                                                                                                                          |
| Pick workspace mode         | `mod+shift+x`   | `mod+shift+l` reuses the previous worktree directly.                                                                                     |
| Pick Git branch             | `mod+shift+g`   |                                                                                                                                          |

Under **Settings → Chat → Send shortcut**, choose `Enter` or `mod+Enter` for send. `Shift+Enter` inserts a newline in either case.

Use `Left` or `Shift+Tab` to reach the provider list. Use `Right` to return to search or enter the effort picker, and select with `Up`, `Down`, and `Enter`.

## Copy pull request and thread references

- Copy the open pull request URL with `mod+shift+c`. With no PR open, it copies a thread link that pastes as a chip.
- Copy just the open pull request's `#number` with `mod+shift+k`.

Change those shortcuts under **Copy Link or Thread** and **Copy Number** in **Settings → Keybindings**.

## Find

- **Current thread** (`chat.find`, default `mod+f` outside terminals/previews): Searches all messages and plans in the thread (requires an up-to-date server). Use `Enter` / `Shift+Enter` to step through matches and `Esc` to close.
- **Diffs** (`mod+f` inside a diff or PR Code tab): Searches all loaded files in the diff, unfolding matching files. Not configurable. Very large uncommitted diffs only search files loaded so far.
- **PDF** (`preview.find`, default `mod+f`): Search the loaded document with the PDF pane focused. Press Esc to close Find.
- **Browser page** (`preview.find`, default `mod+f` in a desktop browser tab): Searches the open page. If a page handles `mod+f` itself, use the browser's **⋮** menu. Not supported in web clients or streamed browser tabs.

## Hardware keyboards on iPad and Android

- **iPad.** `Cmd+1` through `Cmd+9` open the first nine visible threads. `Cmd+K` opens the palette, where `>` filters to actions. `Cmd+Shift+H` cycles hosts for a new thread. `Return` sends, `Shift+Return` inserts a newline, and `Cmd+Return` uses the other follow-up action. Change Return under **Settings → Keyboard**.
- **Android.** The hardware keyboard uses the same composer shortcuts with Control in place of Command. Return on the software keyboard inserts a newline.

## Edit the configuration file

On the environment's machine, edit the JSON array in `~/.tess/userdata/keybindings.json`.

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

Available context keys: `terminalFocus`, `terminalOpen`, `previewFocus`, `previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `isMac`, `isWeb`, `isDesktop`. Unknown keys evaluate to `false`.

Use `!`, `&&`, `||`, and parentheses to combine context checks.

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

The default `isDesktop` condition on `mod+1` through `mod+9` lets the browser keep those shortcuts for tabs. To use them for threads on web, remove the condition in Settings.

## Precedence

When rules overlap, the final matching entry in `keybindings.json` takes precedence, even if it runs a different command. Put specific rules below general ones.

## Commands with special behavior

- `thread.stop` (`Escape`): Interrupts the running turn when no dialog, menu, Find bar, or text input (except an empty composer) has focus.
- `thread.popout` (desktop only) opens the thread in its own window or returns it to the main window. Enable **Settings → Labs → Thread pop-out windows** and assign a shortcut to use it.
- `thread.regenerateTitle`: Regenerates the focused thread's title (unbound by default).
- `chat.citeSelection`: Cites the text selected in an assistant message, like clicking **Cite** (unbound by default).
- `thread.undo` (`mod+z`): Undoes recent sidebar actions (unpin, settle, snooze, archive, discard draft) within 5 seconds, including consecutive actions of the same kind.
- `navigation.back` (`mod+[`) / `navigation.forward` (`mod+]`): Moves through visited pages.
- `chat.new` / `chat.newLocal` / `chat.newWithoutProject` (`mod+alt+n`): Start new threads using your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

## Reserved and platform shortcuts

- `mod+w` (desktop) closes the focused terminal, the selected range of right-panel tabs, or the active tab if there is no range. On web, browsers intercept `mod+w`. Rebind `rightPanel.close` and `terminal.close` to a shortcut such as `alt+w`.
- `mod+shift+t`: Reopens the last closed panel tab (files, diffs, PRs, browsers, devices) in order. Browser tabs reopen as fresh sessions. Rebind on web if your browser intercepts it.
- Keep `!terminalFocus` when remapping shortcuts that shouldn't intercept terminal input. `sidebar.toggle` ignores `Ctrl+B` inside terminals so `tmux` keeps its prefix (`Cmd+B` still works on macOS).

## Desktop quit shortcut

In **Hold** mode, the default, hold `Cmd+Q` on macOS or `Ctrl+Q` on Windows or Linux for 1.2 seconds, or press it twice within 500 ms. Choose **Direct** or **Double press** instead under **Settings → General → Confirmations → Quit shortcut**. The application menu's Quit action exits immediately.
