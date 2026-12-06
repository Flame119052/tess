# Prompt links

A prompt link fills a draft with text you can share, for example to hand someone a starting prompt from a pull request review.

Review the draft and send it yourself. The link leaves permissions, branch, and worktree unchanged.

## Create a link

- In the composer, use the command palette's **Copy prompt link**. On a GitHub project, **Copy prompt link with repo and model** includes those choices.
- To reuse a sent message, choose its **Copy prompt link** action.
- To build a desktop link yourself, encode the prompt with `encodeURIComponent` or an equivalent URL encoder.

```text
tess://new?prompt=Explain%20the%20test
tess://new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
tess://new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | GitHub repository (`owner/name` or URL).                          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | GitHub pull request (`owner/name/123` or URL).                    |

## How links open

- With no `repo`, the draft opens without a project on your last-used machine.
- `repo` chooses your most recent project for that repository or offers **Clone** and **Use without project**.
- `provider` and `model` apply when available. Tess shows a notice and uses your defaults otherwise.
- `pr` opens the linked thread. If there is none, confirm checkout to prepare a worktree draft for the PR branch.
- Add `?prompt=…` to a supported thread link to fill that thread's composer. Tess asks before replacing an existing draft.

Tess removes invisible characters such as zero-width or hidden tag characters and warns if the linked prompt included them.

## Share a thread

Use **Copy thread** to get a conversation link. Paste it into a composer as a thread chip. The recipient needs access to the environment that holds the thread.
