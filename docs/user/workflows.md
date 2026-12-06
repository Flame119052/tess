# Workflows

Use a workflow to run several steps that need to survive a server restart. Tess checkpoints completed steps so a resumed run can pick up from the work it saved. For one prompt on a timer, use a scheduled task.

## Create a workflow

1. Enable **Settings → Labs → Workflows** on the host that will run it.
2. Put a TypeScript definition in `~/.t3/workflows/` or in the directory set by `T3CODE_WORKFLOWS`. The server reloads valid definitions as you edit them. [Workflow API and examples](../../skills/t3-workflows/SKILL.md)
3. Open **Workflows** from the command palette to inspect definitions and runs.

Keep older versions of a definition while runs still use them. Increase its version when deploying changed steps alongside active runs.

## Start and inspect runs

```sh
tess workflow start <name> --input '<json>' --key <key>
tess workflow list
tess workflow show <run>
tess workflow resume <run>
```

Use a stable key to avoid starting the same run twice on retry. The run view shows open questions and its agent threads. Answer, resume, or cancel there. Runs need the environment online to advance.

Workflows can also start on schedules, webhooks, or changes reported by a configured issue or pull request host. Run `tess workflow hooks` on the host to inspect webhook paths. Keep those paths private.
