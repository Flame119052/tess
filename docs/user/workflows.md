# Workflows

A workflow is a TypeScript definition that can connect agent turns, code steps, approvals, schedules, webhooks, and issue or PR events. The server checkpoints finished steps so a run can continue after restart.

Use a scheduled task for a single prompt on a timer or webhook. Choose a workflow to coordinate several steps, such as preparing a change, asking for approval, and releasing it.

## Enable workflows

Enable **Settings → Labs → Workflows** on the host that will run them, or set `"workflowsEnabled": true` in `~/.t3/userdata/settings.json` on a headless server. Turning the feature off pauses runs until it is back on.

## Create a workflow

Save `.ts` files under `~/.t3/workflows/` or `T3CODE_WORKFLOWS`. Tess watches the directory and loads valid changes.

- To have an agent write one, copy the [`t3-workflows` skill](../../skills/t3-workflows/SKILL.md) into its skills folder, for example `~/.claude/skills/` or `~/.agents/skills/`, then describe the workflow.
- Edit the host files directly or choose **Definitions** under **Open workflows** in the palette. Saving or deleting through the app requires terminal access.

For example, save a release approval flow to `~/.t3/workflows/release.ts`.

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- Use `T3`, `Effect`, `Schema`, and `Option` without importing them.
- Use letters, digits, `-`, `_`, or `.` in file names. Tess ignores dotfiles and subdirectories as definitions. Store shared helpers in a subdirectory and restart to reload them after editing.
- Leave old versions in place while runs still use them. Bump `version` to deploy new steps alongside unfinished runs.

## CLI commands

```sh
tess workflow start <name> --input '<json>' --key <key>
tess workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
tess workflow show <run>
tess workflow resume <run>
tess workflow cancel <run> [--reason '<why>']
tess workflow questions [--kind <kind>]
tess workflow signal '{"choice":"yes"}' --run <run> --wait <name>
tess workflow signal '<json>' --workflow <name> --channel <channel>
tess workflow withdraw --run <run> --wait <name> [--reason '<why>']
tess workflow hooks
tess workflow store list
tess workflow store set <key> '<json>'
```

- Reuse `--key` on retries or version bumps to deduplicate starts.
- Use `signal` to answer a question or wake a channel wait. A signal sent early buffers for seven days by default.
- Use `withdraw` to cancel a question and return `None` from `ask`.
- `store` reads and writes persistent state shared across runs.

## Questions, tags, and subjects

- To filter questions under **Needs you** or `tess workflow questions --kind <kind>`, declare `asks: { kindKey: "Label" }` in the options and pass `kind` to `ask(...)`. Use `tags([...])` for run filters.
- Add `links: [{ label, url }]` to a question or use choice objects `{ value, description, requireReason }` to require an explanation. Answers store `answeredAt` and `answeredBy`.
- Set `subject(issueOrPrOrThreadOrUrl)` or use `{ subject }` in `start(...)`. This links the subject in run lists, issue and PR views, and `tess workflow list --subject <url>`.

## Concurrency limits

- Use `concurrency: 4` in workflow options to limit total runs to four.
- Use `within("builders", { limit: 4 }, ...)` for a shared limit. A `limit: 1` acts as a lock. Waiting runs are **Queued** in arrival order, and resumed runs get their pools back first.
- Avoid nesting `within` for the same pool or the workflow's own pool. Release a lock before `invoke` if the child needs it. Names starting with `@pool:` are reserved.

## Triggers

- Use `every` for an interval or `daily` for local time. A daily run missed by more than ten minutes while offline is skipped.
- Get secret hook paths with `tess workflow hooks` and prepend the server URL. Tess deduplicates by delivery header such as `X-GitHub-Delivery`, rejects bodies above 1 MiB, and returns 429 above 60 runs per minute. Managed policy can disable webhooks.
- New issues or PRs from **Settings → Source control & issues** can start runs. The server polls about once a minute for items opened after the workflow loads.

## Follow runs, agent threads, and failures

Choose **Open workflows** from the palette on desktop or web. Filter by **Needs you**, **Running**, or **All**, open agent threads, respond to questions, resume, or cancel.

- Each `agent` step starts a regular thread hidden from the sidebar. Follow it from the run. Set `workspace`, `runtimeMode`, `interactionMode`, `title`, typed `returns`, or [linked environments](./remote-access.md#link-another-environment) as needed.
- Code failures retry after 5, 20, and 80 minutes, or immediately on **Resume**. A failed or timed-out agent step pauses for manual resume, except failures to start on an offline host can retry. Cancelling permanently stops active agent turns and child runs.
- Tess keeps up to 500 skipped top-level runs per definition. Adjust **Settings → Labs → Skipped runs kept** or `"workflowSkippedRunsKept"` in `settings.json`.
- A run advances while the server that started it is online.
