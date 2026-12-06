# Prompt links

A prompt link fills a draft with text you can share, for example to hand someone a starting prompt from a pull request review.

Review the draft and send it yourself. The link leaves permissions, branch, and worktree unchanged.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** in a project with a recognized source control host).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
tess://new?prompt=Explain%20the%20test
tess://new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
tess://new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

## How links open

- With no `repo`, the draft opens without a project on your last-used machine.
- `repo` chooses your most recent project for that repository or offers **Clone** and **Use without project**.
- `provider` and `model` apply when available. Tess shows a notice and uses your defaults otherwise.
- `pr` opens the linked thread. If there is none, confirm checkout to prepare a worktree draft for the PR branch.
- Add `?prompt=…` to a supported thread link to fill that thread's composer. Tess asks before replacing an existing draft.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`tess://threads/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host Tess supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

Tess strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

Use **Copy thread** to get a conversation link. Paste it into a composer as a thread chip. The recipient needs access to the environment that holds the thread.
