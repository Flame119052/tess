# Messages and context

Write a prompt in the composer and add the files or references the agent needs. You can also use it to run a skill, queue another turn, or send a follow-up to an active turn.

## Limits and large pastes

- **Message length.** A prompt can contain up to 120,000 characters.
- **Large pastes.** Tess attaches the text as a file at 32 KiB or above, or when pasting would exceed the message limit. Use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` on Windows or Linux to paste inline.

## Formatting

The editor styles your Markdown while you type. Move the cursor into styled text to see the markers. The agent gets the Markdown you entered.

- Disable live styling, list continuation and nesting, and wrapping of selected text in **Settings → Chat → Rich text composer**.
- Standard Markdown triggers (`- `, `1. `, `- [ ] `, `> `, `# `, `---`, and ` ``` ` + Enter) create lists, quotes, headings, rules, and code blocks.
- In lists/quotes, `Shift+Enter` continues (or exits on an empty line), and `Tab` / `Shift+Tab` indents or outdents.
- In code blocks, `Enter` keeps indentation, `Tab` / `Shift+Tab` indents selected lines, and closing ` ``` ` + Enter (or two blank lines) exits the block.

## Attach files

A message can carry up to **100 files**.

<<<<<<< HEAD
- **Images.** Each image can be up to 10 MiB, with an 80 MiB total per message. Tess converts HEIC and HEIF photos to JPEG and resizes large photos.
- **Other files, including video.** Each file can be up to 50 MiB, subject to the environment's limits. The agent receives video as a file path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send a supported video directly to Gemini.
=======
- **Images**: Up to 10 MiB each, 80 MiB total per message. HEIC/HEIF photos are converted to JPEG, and oversized photos are resized automatically.
- **Other files (including videos)**: Up to 50 MiB each (subject to environment limits). On web and desktop, an environment on this computer or one you reach directly over Tailscale takes files up to 2 GiB each. Video attachments pass a file path; only [Antigravity](./providers-antigravity.md#skills-and-attachments) sends supported videos natively to Gemini models.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

Attachments begin uploading to the thread's host when you add them. Wait for the uploads to complete before sending. The provider and model may have their own limits.

- **Web and desktop.** Drag, paste, or select files. If you reload before an upload completes, attach the file again.
- **Mobile.** Select files, use your phone's share sheet, or drag an image in Android split screen.

In the desktop app, when the thread's environment runs on this computer, drag a
folder onto the composer or choose **Folder…** from the attach button to add its
path. Nothing is uploaded, so there is no size limit; the agent reads the folder
in place.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

Set **Settings → Chat → Follow-up behavior** on each client.

- **Queue** saves the message on the server for a later turn.
- **Steer** delivers the message to the active turn when the provider supports it.

Use these shortcuts while a turn is running.

- **Opposite action**: `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) uses the non-default action. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`. On mobile, long-press the send button or use `Cmd/Ctrl+Return` on a hardware keyboard.
- **Send oldest queued message now**: `Ctrl+Enter` sends the first queued message immediately outside the terminal and other text inputs (including while typing in the composer on macOS, or when the composer is empty on Windows/Linux). `Cmd+Shift+Enter` (macOS) or `Ctrl+Shift+Enter` (Windows/Linux) works from anywhere outside the terminal, including while typing in the composer. Remap `thread.steerQueuedMessage` in **Settings → Keybindings**.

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

- **Web and desktop**: Select text in an assistant message or an expanded proposed plan and click **Cite** in the toolbar next to the selection. Click the pencil on the chip to add or edit a comment; click the chip to jump back to the source.
- **Mobile**: Long-press an assistant response or proposed plan, select text, and tap **Cite**. Tap a quote chip to edit its comment, remove it, or jump to the source.

Quotes and comments use part of the prompt limit. They survive copy and paste and the [prompt stash](#prompt-stash).

## Recall a sent prompt

On web and desktop, press `ArrowUp` in an empty composer to recall earlier prompts in the thread. Older prompts load as you reach them. Press `ArrowDown` to move forward. Recall restores prompt text along with thread and machine mentions. Editing a recalled prompt turns it into a normal draft.

## Suggested next prompt

On web and desktop, switch on **Settings → Labs → Suggest next prompt** to see a suggestion in the empty composer after Claude or Codex finishes a turn.

<<<<<<< HEAD
- Accept with `Tab` or dismiss with `Escape`.
- A suggestion costs one cached request on your plan. Claude skips the first turn and skips suggestions when usage is near the limit.
- Use Codex CLI 0.165 or later. Check **Settings → Providers** for updates. Restart open Claude threads to apply the setting.
=======
- Press `Tab` or `Right Arrow` to accept or `Escape` to dismiss.
- Each suggestion uses one cached request against your plan's usage. Claude skips suggestions on the first turn and near usage limits.
- Codex requires CLI version 0.165+ (update in **Settings → Providers**). Open Claude threads pick up the setting after restarting.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Edit an earlier prompt

Choose **Edit from here** below a sent message on web or desktop. Tess rewinds to just before that message and puts it back in the composer.

- **Revert and keep changes** rewinds the conversation.
- **Revert files too** returns the workspace to the earlier checkpoint, including any of your own edits. This requires a worktree with no other thread or active session using that directory.

When the provider supports rewind, later messages leave both its history and the active thread. External actions and separate provider memory are outside the rewind.

## Prompt stash

On web or desktop, use `Cmd+S` or `Ctrl+S` to put away your draft with its files once uploads finish. Press it again in an empty composer to restore the draft. If several drafts are saved, choose from the stash menu.

- The browser keeps up to 100 prompts and leaves them there until you remove them.
- Restore an uploaded file in the environment that received it. Uploads expire after 24 hours. Use **Attach again** or remove an expired file to send the draft.

## Read replies aloud

Choose a speech provider in **Settings → Voice → Read aloud**, then use **Read aloud**
beside a completed assistant reply. Select it again to stop playback. Leaving the
thread stops it; on mobile, screens opened over the thread, such as a file preview, keep it
reading. Code blocks are skipped by default.

The paragraph and the word being read are highlighted, and the thread scrolls along until
you scroll away. ElevenLabs reports when each word is spoken. For Grok TTS, OpenRouter and local
models, the highlighted word is an estimate unless you download **Word timing** (about 200 MB) in
**Settings → Voice → Read aloud**. With it, your environment lines the reply's words up with the
audio, and reading picked up at a word starts right on it rather than at its sentence. Words not
written in the Latin alphabet are still estimated.

While a reply is read, a small player above the composer pauses, stops, and changes the speed,
and brings you back to the word being read after you scroll away. Click or tap any word in the
reply to continue reading from it. You can also select text in a reply and choose **Read from
here**.

System voices run on your device. Grok TTS, OpenRouter, and ElevenLabs send the reply text
through your selected environment and use API billing. They share the API keys saved for dictation. Choose a model and
voice, then use the preview to try it. For OpenRouter, you can choose **Sign in with OpenRouter**
instead of pasting a key: OpenRouter creates a key for your environment after you approve it. If
your environment isn't reachable over HTTPS or on this computer, OpenRouter shows a code to paste
back into T3 Code instead.

**Local model** reads replies on your selected environment, so the text never leaves it.
Download a model once from the same settings page, where you can search models and filter them by
language. The list starts filtered to your language, so clear the filter to see every model.
Kokoro (about 220 MB) is the default, with natural English voices plus Spanish, French, Hindi,
Italian, and Portuguese. Qwen3-TTS 1.7B (about 2.8 GB) sounds the most natural and reads numbers
and units best in ten languages, but needs a GPU and about 7 GB of memory; Qwen3-TTS 0.6B (about
2 GB) is close behind and lighter. Tiny models such as Kale TTS, Piper, Kitten TTS Mini, and
Pocket TTS stay fast without a GPU, while the largest need a GPU and several gigabytes of memory.
Models with recorded voices imitate speakers from LibriTTS-R audiobook recordings. A few models
are licensed for non-commercial use only, and their descriptions say so. Like dictation models,
they reuse a copy already in the Hugging Face cache, and on web or desktop you can paste the path
of a copy elsewhere and choose **Use existing**. Local models use the GPU through Metal on Apple silicon Macs and Vulkan on Windows
and Linux, and run on macOS, Windows, and Linux with glibc 2.28 or newer.

On mobile, **Background playback** allows speech to continue while the app is in the background.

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

- **Pull requests (`#`)**: On web and desktop, type `#` to browse recent PRs in the current repository (linked PRs appear first), type digits to match by number, or type a word to search by text.
- **Threads (`@`)**: Type `@` and part of a thread title to reference a thread on the same server (or on a linked machine when Linked environments is enabled). You can also drag threads from the sidebar onto the composer, or paste a copied thread link. The prompt carries only a reference—the agent reads the thread on demand. Dropping a thread from an unlinked environment attaches a snapshot transcript file instead.
- **Projects (`@`)**: Type `@` and part of a project name to insert its folder path. Projects on the thread's machine appear with their full paths, even outside the current workspace. This references the project folder without changing the thread's workspace; the agent's file access permissions still apply.
- **Models (`@`)**: Type `@` and part of a model or provider name (e.g. `@opus` or `@opus:opencode`) to reference a model in your prompt (such as for delegation) without changing the thread's model.
- **Images vs. files**: Images keep a thumbnail shelf above the composer plus optional inline chips; files live only as inline chips (deleting the last chip removes the file).

## Attached files

Select any file chip in a draft or sent message to preview it (syntax-highlighted code/JSON, rendered/raw Markdown/HTML/CSV/TSV, audio playback, and ZIP folder browsing). Select **Load anyway** when a remote attachment exceeds the preview download limit.

When a preview asks for a file password, enter it and select **Unlock**. Tess uses the password on your device. Web and desktop can unlock supported PDF, ZIP, Office, and OpenDocument files. The mobile app can unlock ZIP attachments, and Android can unlock PDFs. Ebooks protected by DRM need a compatible reader.

## Images and videos in messages

Select an attachment or link to preview media.

- On web and desktop, right-click to save it or copy its path or URL.
- On mobile, hold the thumbnail and select **Save or share**.

A link points to the original file on the host. If the file moves or is removed, its preview stops working. Save a copy to keep it.

## Files outside the workspace

Agent links to files outside the workspace open read-only. An external HTML file cannot load scripts, styles, or images from its neighboring files.

## HTML and PDF files in the file viewer

Web and desktop render HTML and PDF. HTML runs in a sandbox, and links to a specific line open the source. On iOS, PDFs open in the native viewer. Android uses an installed PDF viewer.
