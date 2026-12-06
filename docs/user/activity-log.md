# Activity log

Expand a conversation summary to see the agent's commands, edits, searches, and tool calls.

## Inspect tool calls

- On web and desktop, open a summary group to check command input, status, and exit codes.
- Open an individual call for output. Running commands stream, and long logs show the newest output.
- To inspect an edit, choose **Open diff** beside the file.

## Hide tool calls

Choose **Settings → Chat → Tool calls in chat** on web or desktop, or **Settings → Appearance → Tool calls in chat** on mobile. Each device or browser keeps its own choice.

| Mode                   | Behavior                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| **Show all** (default) | Display each call and its summary.                                                        |
| **Hide successful**    | Show active calls and keep failures visible.                                              |
| **Hide all**           | Show **Thinking** during the turn in place of the calls.                                  |
| **Zen**                | Show your prompt and the final reply. A reply completed before a steer stays visible too. |

Questions, approvals, and errors stay visible. Find reveals hidden intermediate messages temporarily on web and desktop.

## Screen reader announcements

To hear progress in the open thread, use **Settings → Chat → Screen reader announcements** on web or desktop. This setting is per device or browser.

- **Status only.** Hear when a turn begins, needs approval or an answer, or ends.
- **Status and messages.** Also hear completed intermediate replies. Long replies are shortened. After **Done**, read the final reply yourself.
- **Everything.** Hear the current step too. When steps change rapidly, the reader may skip to a newer one.

Announcements follow the turn even when tool calls are hidden. They omit agent reasoning.

### Screen reader window title

Enable **Settings → Chat → Screen reader window title** to put the status, thread title, and project in the title. **Working**, **Needs approval**, or **Needs your input** clears when the turn ends.

Taskbars, window switchers, and screen shares can show this title. Time trackers that group by title may count each status on its own.
