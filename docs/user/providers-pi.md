# Pi

Tess uses the models, login, extensions, skills, and native history of your [Pi](https://pi.dev) installation. Use Pi 0.84.3 or later with Node.js 22.19 or later.

## Set up Pi

1. Install on the host with Pi's installer or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`.
2. Run `pi` and `/login` in a host terminal, using SSH for a remote host. You can also set a model provider API key in the Pi instance's environment.
3. Enable **Pi** in **Settings → Providers** and refresh. Specify **Binary path** if the server cannot find `pi` on `PATH`.

- Use `--provider` with `--model` if you set launch arguments. Tess owns execution mode and session selection and rejects flags that override those choices.
- Use `pi update` for an installer-managed copy, or use your package manager, for example `nix profile upgrade pi`.

## Features and extensions

<<<<<<< HEAD
- Pi supplies models, thinking levels, and `serviceTiers`, which appear as speed choices.
- Pi uses native sessions for resume, rollback, and forks on the same instance. Provider switches use a [portable handoff](./portable-handoffs.md).
- `$` shows user and trusted project skills. Extension `select`, `confirm`, `input`, and `editor` prompts appear in the composer. Check the activity log for notifications and the composer area for status.
- `delegate_task` starts a full Tess child thread. Pi's example `subagent` extension also shows progress and results read-only.
=======
- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- Anthropic's Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 get a Fast option without a custom Pi model definition. Fast on Anthropic's Messages API sends `speed`; other selected tiers send `service_tier`. Standard leaves the endpoint's default.
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./portable-handoffs.md).
- **Skills & extensions**: Pi user and trusted project skills appear in `$`. Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, notifications appear in the activity log, and status text appears near the composer.
- **Subagents**: T3 Code's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** behaves as Supervised. Changing mode restarts Pi and resumes the same conversation. These permissions cover Pi tools and do not provide an OS sandbox.

## Troubleshooting

- If project extensions, skills, or MCP are skipped, run `pi` in that checkout with the same `PI_CODING_AGENT_DIR`, use `/trust`, and open a new thread in its worktree. Use `--no-approve` to leave project files disabled and hide the notice.
- If discovery fails, choose **Pi default** to start an interactive session for startup prompts.
- To see context usage, turn on **Settings → Appearance → Thread details → Context window**. Some providers only report it after their first reply.
