# Messages and context

Write a prompt in the composer and add the files or references the agent needs. You can also use it to run a skill, queue another turn, or send a follow-up to an active turn.

## Limits and large pastes

- **Message length.** A prompt can contain up to 120,000 characters.
- **Large pastes.** Tess attaches the text as a file at 32 KiB or above, or when pasting would exceed the message limit. Use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` on Windows or Linux to paste inline.

## Formatting

The editor styles your Markdown while you type. Move the cursor into styled text to see the markers. The agent gets the Markdown you entered.

- Turn off live styling under **Settings → Chat → Rich text composer**.
- Use `- `, `1. `, `- [ ] `, `> `, `# `, `---`, or three backticks followed by Enter to start a Markdown block.
- In a list or quote, `Shift+Enter` continues the block. On an empty line it exits. Use `Tab` and `Shift+Tab` to move a list item in or out.
- In code, `Enter` preserves indentation. Use `Tab` or `Shift+Tab` to move the selected lines. Close the fence and press Enter, or enter two blank lines, to leave the block.

## Attach files

A message can carry up to **100 files**.

- **Images.** Each image can be up to 10 MiB, with an 80 MiB total per message. Tess converts HEIC and HEIF photos to JPEG and resizes large photos.
- **Other files, including video.** Each file can be up to 50 MiB, subject to the environment's limits. The agent receives video as a file path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send a supported video directly to Gemini.

Attachments begin uploading to the thread's host when you add them. Wait for the uploads to complete before sending. The provider and model may have their own limits.

- **Web and desktop.** Drag, paste, or select files. If you reload before an upload completes, attach the file again.
- **Mobile.** Select files, use your phone's share sheet, or drag an image in Android split screen.

For playback and download options, see [Images and videos in messages](#images-and-videos-in-messages).

## Send while the agent is working

Set **Settings → Chat → Follow-up behavior** on each client.

- **Queue** saves the message on the server for a later turn.
- **Steer** delivers the message to the active turn when the provider supports it.

Use these shortcuts while a turn is running.

- For the other action, press `Cmd+Enter` on macOS or `Ctrl+Enter` on Windows or Linux. Add Shift if that shortcut already sends your message. On mobile, hold the send button or use `Cmd/Ctrl+Return` on a hardware keyboard.
- To steer with the first queued message and keep the current draft, press `Cmd+Shift+Enter` or `Ctrl+Shift+Enter`. Remap `thread.steerQueuedMessage` in **Settings → Keybindings**. This [keybindings file](./keybindings.md#edit-the-configuration-file) rule uses `mod+enter` when the composer is empty:

```json
{
  "key": "mod+enter",
  "command": "thread.steerQueuedMessage",
  "when": "composerFocus && turnRunning && composerEmpty"
}
```

- To edit the newest queued message, press `Option+Up` on macOS or `Alt+Up` elsewhere at the start of the composer. The command is `thread.editQueuedMessage`.

Commands such as `/compact` and `/context` run after the active turn finishes. [Goal commands](#goals) can run during it.

## Queue messages offline on mobile

The mobile client keeps a local copy of draft attachments for preview and offline queueing. Reconnecting resumes uploads. Restarting the app retains drafts and the messages you queued.

## Custom models and defaults

- **New threads.** Tess remembers your last provider, model, and options. A model set by the project takes precedence. Unset reasoning and service-tier options use the provider's defaults.
- **Unlisted models.** Add them under **Settings → Providers → Models** on web or desktop. Antigravity uses its account catalog.
- **Rename a built-in model on every client.** Set the name on the environment in `userdata/settings.json`:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Quote an assistant response

- **Web and desktop.** Select part of an assistant reply and choose **Cite in composer**. Use the chip's pencil to write or revise a comment, or select the chip to go back to the quoted reply.
- **Mobile.** Long-press the reply, select the text, and tap **Cite**. Tap the quote chip to go to the source, edit its comment, or remove it.

Quotes and comments use part of the prompt limit. They survive copy and paste and the [prompt stash](#prompt-stash).

## Recall a sent prompt

In an empty composer, press `ArrowUp` for earlier prompts in this thread and `ArrowDown` for newer ones. Recall restores the text. To reuse attachments or context chips, add them again. Once you edit the recalled text, it becomes a draft.

## Suggested next prompt

On web and desktop, switch on **Settings → Labs → Suggest next prompt** to see a suggestion in the empty composer after Claude or Codex finishes a turn.

- Accept with `Tab` or dismiss with `Escape`.
- A suggestion costs one cached request on your plan. Claude skips the first turn and skips suggestions when usage is near the limit.
- Use Codex CLI 0.165 or later. Check **Settings → Providers** for updates. Restart open Claude threads to apply the setting.

## Edit an earlier prompt

Choose **Edit from here** below a sent message on web or desktop. Tess rewinds to just before that message and puts it back in the composer.

- **Revert and keep changes** rewinds the conversation.
- **Revert files too** returns the workspace to the earlier checkpoint, including any of your own edits. This requires a worktree with no other thread or active session using that directory.

When the provider supports rewind, later messages leave both its history and the active thread. External actions and separate provider memory are outside the rewind.

## Prompt stash

On web or desktop, use `Cmd+S` or `Ctrl+S` to put away your draft with its files once uploads finish. Press it again in an empty composer to restore the draft. If several drafts are saved, choose from the stash menu.

- The browser keeps up to 100 prompts and leaves them there until you remove them.
- Restore an uploaded file in the environment that received it. Uploads expire after 24 hours. Use **Attach again** or remove an expired file to send the draft.

## Voice input

Use the microphone or `mod+shift+d` on web and desktop. Your choice in **Settings → Voice** determines whether audio stays on the device or goes to an environment or service. [Voice input setup and microphone priority](./voice-input.md)

## Queued messages

Look for the queue at the end of the conversation on web or desktop, or above the composer on mobile. Each queued item has three actions.

- **Send now** steers a running turn or puts a slash command first in the queue.
- **Edit** brings back the queued text and files and keeps the draft you were already writing.
- **Remove** cancels that item.

Stopping the agent or restarting the server leaves the queue paused in order. Select **Resume** in an empty composer or send something new. Providers with native continuation can resume without receiving a new prompt.

## Commands and skills

Type `/` for commands and `$` for skills available to the current provider and environment.

- To keep skills out of the slash menu, turn off **Settings → Chat → Show skills in slash menu** under Advanced.
- Put provider commands at the start of the message. Tess commands such as `/model` and `$` skills can appear on any line.
- Run `/compact` to reduce context usage on providers that support it.
- Run `/clear` to start a provider session inside this thread. Earlier messages and diffs remain above the **New session** divider.
- After editing skills, plugins, or MCP servers, run **Restart agent session** from the command palette before sending again.
- Show context usage with **Settings → Appearance → Thread details → Context window**. For Claude's automatic idle cleanup, see [Compact long conversations](./providers-claude.md#compact-long-conversations).

## Goals

On Codex, Claude, or OpenCode 2.2.5 or later, send `/goal <criteria>` to have the agent work across turns until it meets your criteria. For example, send `/goal all tests in packages/api pass`.

- Use `/goal` by itself to see the goal or `/goal clear` to remove it.
- On Codex and OpenCode you can use `/goal pause` or `/goal resume`. Stopping pauses the goal.
- Stopping Claude ends the turn and keeps the goal active for your next message.
- A new goal or `/goal resume` interrupts the turn unless queued. Clearing or pausing interrupts only while the agent is acting on that goal.

## Context in your message

Add a file, terminal excerpt, review comment, browser annotation, PR, or thread at the cursor as a chip. Open a chip to inspect it or return to its source. Copy and paste and the [prompt stash](#prompt-stash) keep this context.

- **Pull requests (`#`).** On web and desktop, type `#` to see recent PRs for this repository, with linked PRs first. Enter digits for a number or a word for a text match.
- **Threads (`@`).** Search by thread title on this server or a linked host. You can also drag a sidebar thread into the composer or paste its copied link. The agent reads the referenced thread on demand. A drag from an unlinked environment attaches a transcript snapshot.
- **Models (`@`).** Type part of a model or provider name, such as `@opus` or `@opus:opencode`, to reference it for work such as delegation while keeping the thread's selected model.
- **Images and files.** Images show in a thumbnail shelf and can also have inline chips. Other files appear as chips. Removing the last chip removes that file from the draft.

## Attached files

Open a draft or sent file chip to see its preview. The viewer highlights code and JSON, shows rendered or raw Markdown, HTML, CSV, and TSV, plays audio, and browses ZIP files up to 50 MB. Save large text files to see the parts omitted from the preview.

## Images and videos in messages

Select an attachment or link to preview media.

- On web and desktop, right-click to save it or copy its path or URL.
- On mobile, hold the thumbnail and select **Save or share**.

A link points to the original file on the host. If the file moves or is removed, its preview stops working. Save a copy to keep it.

## Files outside the workspace

Agent links to files outside the workspace open read-only. An external HTML file cannot load scripts, styles, or images from its neighboring files.

## HTML and PDF files in the file viewer

Web and desktop render HTML and PDF. HTML runs in a sandbox, and links to a specific line open the source. On iOS, PDFs open in the native viewer. Android uses an installed PDF viewer.
