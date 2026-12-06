# Tess user guide

Start here to understand where your agents run and find the guide for what you want to do.

## How Tess works

Tess connects desktop, web, and mobile clients to the computer that runs your coding agents. The host can be your own desktop, laptop, or server.

### Core concepts

- **Environment and clients.** An environment is the server that has your code and provider CLIs. The browser, desktop, or phone opens a client connection. A single client can connect to multiple environments.
- **Coding agents.** Use Claude Code, Codex, Cursor, Grok Build, Antigravity, OpenCode, Kiro, Pi, Muse Code, fx, or an [ACP agent](./providers-acp.md). Switch providers or models mid-thread, or have an agent delegate work to another.
- **Projects.** Point a project to a Git checkout, a [folder with several repositories](./multi-repo-projects.md), or a plain folder on the environment. Use a [scratch thread](./thread-sidebar.md#start-without-a-project) for work without a project.
- **Threads and worktrees.** Use a thread for each task. Open it in the existing checkout or choose **New worktree** so concurrent tasks can use separate branches and directories.
- **Permissions.** Set a mode for each thread. **Supervised** asks for approval, **Auto-accept edits** can approve edits, **Auto** uses provider review where supported, and **Full access** runs without routine approval prompts.

## Prerequisites and expectations

- Connect your own subscription or API key. Install and sign in to at least one provider on the host. The Codex ChatGPT and Antigravity setup flows can do that from Tess.
- The host's agent talks directly to its provider when you send code or prompts. [Data and privacy](../fork/data-and-privacy.md)
- Keep the host awake while working remotely. If it sleeps or shuts down, agents cannot continue. On an always-on host, use the [background service](./background-service.md).
- Use Git for branches, worktrees, turn diffs, and PR actions. For issues and PRs, sign in with a supported CLI or token.
- Provider support depends on the installed coding agent. A compatible local endpoint such as Ollama can generate short text like titles. [Text generation](./text-generation.md)
- Appearance, keybinding preferences, and saved PR views are per device. Provider configuration, thread rules, cleanup, and scheduled tasks live on the server, with project overrides where supported.

## Quickstart

1. [Install Tess](./install.md) on the environment that will run the agent.
2. Set up one agent on the [Welcome page](./welcome-page.md) or in **Settings → Providers**. For example, run `claude auth login` or `codex login` on the host.
3. Open or clone a project and [start a thread](./thread-sidebar.md).
4. To work from another device, start direct pairing with `tess up --lan` or connect with Tailscale or managed SSH. [Remote access](./remote-access.md)

---

## Documentation index

### Getting started

- [Install Tess](./install.md) — Desktop app, `tess` CLI, mobile app, WSL, and provider setup.
- [Welcome page](./welcome-page.md) — First-run setup and importing existing Claude, Codex, and Pi sessions.
- [FAQ](./faq.md) — Common questions on pricing, subscriptions, privacy, limits, and troubleshooting.
- [Threads from older Tess versions](./thread-migration.md) — V1 → V2 database migration and recovery backups.

### Everyday workflow

- [Working with threads](./thread-sidebar.md) — Starting threads, scratch threads, pinning, settling, snoozing, archiving, and side chats.
- [Messages and context](./composer.md) — Composer formatting, attachments, queueing/steering, `@` threads/models, `#` PRs, `/goal`, stash, and rewind.
- [Permission modes](./permission-modes.md) — Supervised, Auto-accept edits, Auto, Full access, push-hook prompts, and provider differences.
- [Diffs and workspace files](./diffs.md) — Turn diffs, branch comparisons, commits view, file editor, and inline review comments.
- [Source control](./source-control.md) — GitHub, GitLab, Forgejo/Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear issues, PR review guides, stacks, and PR watching.
- [Activity log](./activity-log.md) — Inspecting tool calls, hiding work logs / Zen mode, and screen reader announcements.
- [Subagents and delegation](./subagents.md) — Delegated Tess child threads and provider-native subagents.
- [Context in portable handoffs](./portable-handoffs.md) — How conversation context transfers across provider switches and forks.
- [Files in question answers](./question-attachments.md) — Attaching files and images when answering agent questions.
- [Terminal](./terminal.md) — Integrated host terminals, scrollback limits, custom shells, and fish config.

### Workspace tools & media

- [Built-in browser](./browser.md) — Preview tabs, profiles, viewports, element picker, annotations, recordings, and agent browser access.
- [Import browser sessions](./browser-import.md) — Copying cookies from Chrome, Safari, Firefox, Zen, or Helium into the desktop preview browser.
- [Use Tess as your default browser](./default-browser.md) — Opening links and HTML files in Tess on macOS.
- [Devices](./devices.md) — Live iOS Simulators, Android Emulators, physical Android devices, SSH device hosts, and Simlock pools.
- [Visual replies and MCP apps](./html-renders.md) — Inline HTML charts/diagrams/mockups and interactive MCP Apps.
- [SnapShots](./snap-shot.md) — Desktop window capture with accessibility text attached to drafts.
- [Voice input](./voice-input.md) — On-device, environment, and cloud speech-to-text dictation and transcript cleanup.
- [Prompt links](./prompt-links.md) — Shareable prefilled draft links and thread links.

### Projects, automation & customization

- [Settings and project overrides](./project-settings.md) — Scope inheritance, pinning/archiving projects, worktree cleanup, scheduled tasks, and webhooks.
- [Project configuration (`t3.json`) and actions](./t3-json.md) — Checked-in repo config, setup/dev/settle scripts, and schema reference.
- [Projects with several repositories](./multi-repo-projects.md) — Multi-repo folders, external folders, submodules, and custom worktree layouts.
- [Workflows](./workflows.md) — Durable multi-stage TypeScript workflows (Labs) with schedules, webhooks, and approvals.
- [Text generation models](./text-generation.md) — Fast/cheap API models for titles, commits, PR descriptions, and voice cleanup.
- [Appearance and themes](./appearance.md) — Built-in themes, custom palettes/CSS, background images, LaTeX math, and environment themes.
- [Keybindings](./keybindings.md) — Shortcuts, `keybindings.json` syntax, `when` conditions, and hardware keyboards.
- [Keyboard focus](./keyboard-focus.md) — Full keyboard workspace navigation (`F6`, sidebar, and settings).

### Providers

- [Codex](./providers-codex.md) — ChatGPT sign-in, CLI/shadow-home multi-account, image generation, async questions, Daybreak.
- [Claude](./providers-claude.md) — Multi-account `CLAUDE_CONFIG_DIR`, idle compaction, skills, MCP OAuth, Claude in Chrome, OpenRouter.
- [Cursor](./cursor.md) — Local Cursor SDK sign-in, MCP/plugins, and Windows sandbox notes.
- [Grok Build](./providers-grok.md) — Grok CLI setup, `XAI_API_KEY`, `GROK_HOME`, and permissions.
- [Antigravity](./providers-antigravity.md) — Managed runtime, Google/Vertex sign-in methods, skills, and quotas.
- [OpenCode](./providers-opencode.md) — OpenCode 1.x/2.x, local vs. external servers, compaction, and approvals.
- [Kiro](./providers-kiro.md) — Kiro CLI V3, custom agents, and permissions.
- [Pi](./providers-pi.md) — Pi setup, extensions, thinking/speed tiers, and folder trust.
- [Muse Code](./providers-muse.md) — Muse CLI, `META_API_KEY`, and limitations.
- [fx](./providers-fx.md) — fx backends, effort, skills, and permissions.
- [ACP providers](./providers-acp.md) — ACP Registry agents and local ACP commands.

### Remote, mobile & integrations

- [Remote access](./remote-access.md) — LAN/Tailscale pairing, desktop SSH, multi-route failover, load balancing, and linked environments.
- [Mobile notifications](./mobile-notifications.md) — iOS Live Activities and widgets, plus Android Live Updates.
- [Outside agents](./outside-agents.md) — Connecting Claude Code, Codex, ChatGPT, or bots to Tess over MCP, plus `tess thread` host scripting.
- [Secrets](./secrets.md) — 1Password CLI references and private in-thread agent secret cards.
- [1Password service account](./secrets-1password-service-account.md) — Headless 1Password setup with a service account token.
- [1Password Connect](./secrets-1password-connect.md) — Headless 1Password setup with a Connect server.

### Operations, monitoring & admin

- [Running Tess in the background](./background-service.md) — Background user service, `service.env`, Linux OOM protection, and `tess doctor`.
- [Updating Tess](./updating.md) — Updating desktop, servers, providers, Nightly releases, and restart continuation.
- [Usage and limits](./usage.md) — Token/cost tracking, custom model pricing, pooled subscription quotas, CLIProxyAPI hubs, and HTTP quota sources.
- [Maintenance, power, and diagnostics](./diagnostics.md) — Background activity profiles, keep awake, Diagnostics UI, and `tess trace`.
- [CLI reference (`tess`)](./cli.md) — Complete overview of `tess` subcommands.
- [Data and privacy](../fork/data-and-privacy.md) and [OpenTelemetry export](./diagnostics.md#export-diagnostics-to-your-own-opentelemetry-receiver)
- [Managed policy](./managed-policy.md) — Machine-wide enterprise configuration via JSON, macOS profiles, and Windows GPO/registry.
- [Open source licenses](./open-source-licenses.md) — Viewing third-party license notices in the app.
