# Messages and context

Pick an agent and model in the composer. A project can set defaults for new threads. Options such as reasoning level depend on the provider.

## Attach files

Use the attachment control, drop files into the editor, or paste an image. Uploads go to the environment that runs the thread. The agent receives the attachment or its saved path, depending on the provider. To add a workspace path instead, choose a file from the `@` menu.

## Send while the agent is working

Queue a message when it should wait for the active turn to finish. Use steering to send it to the current turn when the provider supports it. Providers handle steering with attachments or mode changes differently.

## Reuse context

Type `@` to find files, threads, or models. Use `#` to look up a pull request. Invoke agent skills from the `$` menu. Built-in and provider slash commands appear under `/`.

Select part of a reply to quote it in your draft. Use the prompt stash to set a draft aside. When a provider supports rewind, **Edit from here** lets you revise an earlier prompt and continue from that point. Review any affected workspace changes before rewinding.

You can also add context from the [Diff pane](./diffs.md), [browser annotations](./browser.md), or [voice input](./voice-input.md).
