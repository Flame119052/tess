# Diffs and workspace files

Use a thread's Diff pane to see changes or files and attach a line-specific comment for the agent.

## Diff pane

On web or desktop, open **Diff** in the right panel and choose what to compare.

- **Turn changes.** Review edits, commits, and conflict resolutions made by a particular turn. Unrelated changes from `git pull`, `merge`, or `rebase` are omitted.
- **Uncommitted.** Review what's in the working tree now.
- **Changes.** Compare the whole branch with its base.
- **Commits.** Open local commits individually, up to the newest 100.

For a [multi-repo project](./multi-repo-projects.md), choose the repository beside the source picker.

- Use `mod+f` in the diff to search all loaded files. Tess unfolds matches and lets you step through them with `Enter` or `Shift+Enter`.

## Workspace files

Open a file from an agent link, the file picker, or a diff. You can read or edit beside the conversation. A remote connection needs `filesystem:write` to edit.

- The viewer highlights code and JSON, shows raw or rendered Markdown, HTML, CSV, and TSV, previews PDF, and browses ZIP archives up to 50 MB.
- A file outside the workspace is read-only.

## Inline review comments

Highlight lines in a file or diff and write a review comment. Tess keeps each selection as an inline chip so you can send feedback across several files in one prompt.

## Diff settings

Under **Settings → Diffs & pull requests**, choose how Tess shows changes.

- Choose **Diff layout** for unified or side-by-side changes.
- Set **Diff colors** to the standard or colorblind-friendly palette.
- Turn on **Hide whitespace changes** to filter edits that only affect whitespace.
- Set **Default diff file state** to open diffs expanded or collapsed.
- Enable **Open pull requests and changes panels proactively** to surface relevant panels at the end of turns.
- Enable the pull request link preference to open PRs and local commit links in Tess. Hold `Cmd` or `Ctrl` when clicking to open them in your external browser.
