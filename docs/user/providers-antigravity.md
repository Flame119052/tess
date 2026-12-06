# Antigravity

Tess runs Google's Antigravity ACP agent on the selected environment and can manage its runtime and sign-in separately from your shell or IDE.

## Set up Antigravity

1. Pick a host in **Settings → Providers** on desktop or web and turn on **Antigravity**.
2. Install the managed runtime with at least 1.25 GiB available. It supports Apple Silicon or Intel macOS, x64 or ARM64 Linux with glibc or musl, and x64 or ARM64 Windows.
3. Select **Sign in**, finish in the browser, and wait for the provider card to list models. Once installed, you can also sign in from mobile.

- For remote sign-in, paste Google's temporary code or full completion URL into the code field.
- To use the [Antigravity CLI](https://antigravity.google/docs/getting-started) you installed, set **Binary path** to `agy`. Leave it blank to use the managed runtime or find the CLI on the server's `PATH`.
- Update with **Update Antigravity**. Tess needs 1.5 or newer and recommends at least 1.5.12. Active threads keep their original runtime until they finish.

### Sign-in methods

Configure the instance's **Sign-in method**.

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys live outside `settings.json`. `GEMINI_API_KEY` and Google variables in the host's environment do not replace the configured sign-in method.

## Models, planning, and goals

- The account supplies models and thinking levels. Claude and GPT appear when included in the plan.
- Send `/plan` for planning, `/compact` to summarize where supported, or `/clear` to start a new session.
- **Edit from here** starts a new session with the retained conversation.
- Send `/goal <objective>` with a runtime that supports goals. To interrupt, click **Stop**, then ask Antigravity to stop pursuing the goal. Goal pause, resume, and clear are unavailable.
- Inspect batched subagents in **Subagent work** or **Work** on mobile. The activity is read-only.
- On startup, Antigravity may leave empty, untracked `.gemini/skills` and `.agents/skills` folders.

### Skills and attachments

- Search order for project skills is `.gemini/skills`, `.agents/skills`, and `.agent/skills`.
- Global skills come from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills`. To add `~/.agents/skills`, list it in `~/.gemini/config/skills.json` or `.agents/skills.json`.
- Images and audio go directly to the model, PDFs and text are documents, and other files use their saved paths. Supported video goes directly to Gemini.

## Multiple accounts and removal

Create a distinct instance for each Google account under **Settings → Providers**. Instances can share one installed runtime.

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

## Usage and troubleshooting

- Look under **Usage → Limits** for five-hour and weekly Gemini limits and shared Claude or GPT limits.
- Refresh the model list and access with **Refresh provider status** on web or desktop, or **Refresh models** on mobile.
- If you see `SUBSCRIPTION_REQUIRED` or a restriction, check [Google's account plans](https://antigravity.google/docs/plans).
