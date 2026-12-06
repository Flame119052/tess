# Pi

Install [Pi](https://pi.dev) on the environment with Node.js 22.19 or newer. Open `pi` there, use `/login`, then enable Pi and refresh it in **Settings → Providers**. If you set `--provider` in the instance's launch arguments, set `--model` as well.

Pi supplies its model catalog, thinking levels, skills, and extension prompts. Same-instance forks, resume, and rollback use Pi's native session files. Switching providers uses a [portable handoff](./portable-handoffs.md).

**Supervised** asks before commands and writes. **Auto-accept edits** allows Pi's edit and write tools. **Full access** allows its tools without prompts. Pi falls back to **Supervised** for **Auto**. These permissions govern Pi tools.

If trusted project skills or extensions are missing, run `pi` in that project on the host with the same configuration and use `/trust`. Then start a new thread in the worktree.
