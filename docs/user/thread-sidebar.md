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

<<<<<<< HEAD
The **Working** section starts on under **Settings → General → Working section** for each device. It groups unpinned threads below Active when they run or wait on subagents, watched PRs, or monitors. They return to the top of Active on completion, error, or a request for input.

With this setting, Active sorts by most recent return. Turn off Working to reorder it manually.

### Group threads by project (beta)

Use **Settings → Labs → Boring sidebar (group by project)** on web or desktop to group active threads in collapsible project folders. Pinned remains above them and Snoozed and Settled below. Grouping disables Working and drag-reordering, while dragging a thread into the composer remains available.
=======
Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

- **Add threads** (web/desktop): Open **Add to group** in a thread's menu and pick a group, or choose **New group…** to name one. Select several threads first to add them together. **Remove from group** takes a thread out.
- **Start a thread in a group** (web/desktop): Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized.
- **What each row shows**: Only the details that differ between the group's threads: machine, model, pull request, or project. Details that all threads share are left out.
- **Act on the group** (web/desktop): Right-click the group's heading or open its **⋯** menu. It renames or ungroups the group's threads. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile shows groups. Create and edit them on web or desktop. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works).
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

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

<<<<<<< HEAD
- For a **Limited** thread, click **Resume** in an empty composer or send a message after reset. If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**. Defaults live under **Settings → Threads → Resume after usage limits** or **Snooze until limits reset**.
- Follow subagents from the card or **Agents**. Stopping a parent stops its delegated tasks. Provider-native child threads are read-only, so message their parent to give instructions.
- On web or desktop, thread details lists ports for dev servers started by its terminals or a Claude agent. Select a server to open the browser panel or use **Stop** on macOS or Linux.
- Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows.
=======
- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**).
- **Subagents**: Follow delegated work from the conversation card, **Lineage**, or the right panel's **Subagents** tab on web/desktop (which opens automatically when proactive panels are enabled, stays closed for the same subagents after dismissal until a new subagent starts, and can always be opened manually), or the **Agents** button and inspector on mobile. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only; message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Open a thread beside the one you are in

On web and desktop, [linked threads](./remote-access.md#read-a-linked-machines-threads), side chats, and subagents open in right panel tabs by default.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**, then right-click a thread in the sidebar and choose **Pop out into window**. The chat opens in its own window, so you can keep it on another screen while you work in the main window.

- The main window shows **Bring back here** for that thread. Closing the pop-out, or **Return to main window** in the right-click menu, also brings it back.
- A pop-out has the chat and composer only. A diff, file, pull request, or preview opened from it returns the thread to the main window with that panel open. **Run in terminal** returns the thread to the main window but does not run the command: run it again there.
- Pop-outs close with the main window.

## Side chats

A side chat starts with its parent's folder, context, model, and permissions. Use it to ask a question without adding messages to the main conversation.

<<<<<<< HEAD
- On web or desktop, send `/side <question>` or `/btw <question>`, or use **+ → Side chat** in the right panel.
- Find it in **Side chats** in thread details on web or desktop, or above the composer on mobile. It does not appear in the main sidebar.
- Use **Add to chat** or mention the side chat's title with `@` in the parent composer. External OpenCode servers cannot read the referenced chat.
- When you close an unused side chat it is deleted. Deleting or archiving the parent also deletes or archives its side chats.
=======
- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
