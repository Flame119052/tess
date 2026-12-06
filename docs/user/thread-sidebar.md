# Working with threads

Give each task its own thread. Use **New worktree** for an independent Git branch and directory. Threads in the same checkout share its branch, and Tess blocks branch switches there during a turn.

## Start a thread

- On web and desktop, **New thread** opens the project picker if several projects are open and the sidebar is not filtered to one. `Shift`-click to stay in the current project. From the branch toolbar, choose **New thread in this worktree** to reuse a checkout.
- On mobile, **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- New threads reuse the previous model and mode. A project can supply its own model default.

### Start without a project

Select **No project**, or use `mod+alt+n` on web or desktop, to draft in `~/.tess/scratch/<date>-<slug>-<id>`.

- Removing the scratch thread leaves its folder on disk.
- The editor hides Git branch, worktree, and diff controls. Scratch threads require a data directory outside Git.
- Use **Turn into project** in the thread menu to promote the same folder, then choose **Initialize Git** if you need a repository.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by Tess. Use **Move to project…** when you want to attach it to a project again.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, Tess pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by Tess. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- To hide the sidebar on web or desktop, drag its right edge past the minimum width. Hover the left window edge and use the handle to bring it back.
- Drop files on a sidebar row on web or desktop to open that thread and attach them.
- Pin in the menu or drag between **Pinned**, **Active**, and **Settled**. Drag out of **Snoozed** to wake. On mobile use **Arrange threads** or **Move up / Move down**. An up-to-date server syncs custom order.
- After unpinning, settling, snoozing, archiving, or discarding a draft on web or desktop, click **Undo** or press `mod+z` within five seconds.
- To update one title, choose **Regenerate title** from its menu. Use **Settings → Threads → Text generation → Thread title instructions** to change style globally or by project.

### Working section (beta)

The **Working** section starts on under **Settings → General → Working section** for each device. It groups unpinned threads below Active when they run or wait on subagents, watched PRs, or monitors. They return to the top of Active on completion, error, or a request for input.

With this setting, Active sorts by most recent return. Turn off Working to reorder it manually.

### Group threads by project (beta)

Use **Settings → Labs → Boring sidebar (group by project)** on web or desktop to group active threads in collapsible project folders. Pinned remains above them and Snoozed and Settled below. Grouping disables Working and drag-reordering, while dragging a thread into the composer remains available.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

Settle a scheduled task's thread to clear it from Active. An archived destination fails its scheduled runs.

### Settlement rules and hooks

- By default Tess settles an inactive thread after seven days or when its PR closes or merges, even with the clients closed. Active work, prompts for approval or input, and awaited background work block settlement. Use **Settings → Threads** per environment or across **All environments**, including **Keep threads with a PR**.
- Exempt one thread with **Auto-settle behavior → Never** from its menu.
- On desktop or web, drag from **Settle**, **Un-settle**, or **Wake** over a contiguous range. Cancel with `Esc`.
- An offline settle or snooze shows **Pending** or **Waiting to sync**. It syncs when the host reconnects. If the host changed the thread meanwhile, the host's change wins.
- To run a project action such as `cargo clean` when a worktree thread settles, enable **Run in the thread's worktree when the thread settles**, or set `"runOnSettle": true` in `t3.json`.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

Tess links an open PR if it matches an unsettled thread's branch. On web and desktop, right-click a PR link to choose **Link to thread** or **Unlink from thread**. Auto-settlement uses linked PR state.

## Find and reference work

- Use `Cmd/Ctrl+K` to search titles, branches, PRs, projects, and messages across hosts. Use `"exact phrase"` for a literal match. On mobile, search the thread list or press `Cmd+K` on a hardware-keyboard iPad.
- Copy the linked PR URL or, if there is no linked PR, a thread link that pastes as a chip. **Copy → Thread** or mobile **Copy thread** always copies the thread link. Use **Thread ID** in scripts or the `tess` CLI.

## Usage limits, subagents, and thread details

- For a **Limited** thread, click **Resume** in an empty composer or send a message after reset. If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**. Defaults live under **Settings → Threads → Resume after usage limits** or **Snooze until limits reset**.
- Follow subagents from the card or **Agents**. Stopping a parent stops its delegated tasks. Provider-native child threads are read-only, so message their parent to give instructions.
- On web or desktop, thread details lists ports for dev servers started by its terminals or a Claude agent. Select a server to open the browser panel or use **Stop** on macOS or Linux.
- Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows.

## Open a thread beside the one you are in

On web and desktop, [linked threads](./remote-access.md#read-a-linked-machines-threads), side chats, and subagents open in right panel tabs by default.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Side chats

A side chat starts with its parent's folder, context, model, and permissions. Use it to ask a question without adding messages to the main conversation.

- On web or desktop, send `/side <question>` or `/btw <question>`, or use **+ → Side chat** in the right panel.
- Find it in **Side chats** in thread details on web or desktop, or above the composer on mobile. It does not appear in the main sidebar.
- Use **Add to chat** or mention the side chat's title with `@` in the parent composer. External OpenCode servers cannot read the referenced chat.
- When you close an unused side chat it is deleted. Deleting or archiving the parent also deletes or archives its side chats.
