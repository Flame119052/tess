# Welcome page

On first launch, the Welcome page helps you set up a provider, import projects and conversations, and pair a phone. You can start work once one provider is ready.

- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects and their threads**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.

## Agents

<<<<<<< HEAD
Detected providers appear first, with ready agents at the top. **Add more agents** shows the others.

- **Turn on** enables a disabled provider and verifies install and sign-in.
- For Claude Code, **Install** or **Sign in** opens a terminal for the vendor's setup. Settings can continue to offer **Update now**.
- **Set up** for Codex offers ChatGPT sign-in or an existing CLI login.
- Select an agent or **Update** to open its provider card. Use **Browse** for the ACP Registry.
- On desktop, choose **Add to PATH** if the shell cannot find `tess`.

Select **Start** once an agent is ready, or **Start without an agent** to open the workspace now. Checked projects import either way.
=======
Claude Code, Codex, and Antigravity are always listed first. Other agents on the computer follow, then **Add more agents** for everything else.

**Set up** opens one agent and walks you through numbered steps. Only one agent is open at a time.

1. **Install**: Installs the official CLI with the vendor's own installer. **Show command** shows what runs. Skipped when the CLI is already installed.
2. **Sign in**: Press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until you press it.
3. **Paste the code**: When the page shows a code, paste it and press **Finish**. On the same computer the page finishes the sign-in by itself, so there is no third step.

Codex on another device shows a code instead: copy it, then enter it on the page that **Open** shows. **Other ways to sign in** lists other methods, such as an API key, and a terminal. **Cancel** stops the agent's install or sign-in.

- **Set up all**: Installs every agent that is not ready at the same time, then opens them one by one. When one is ready, the next one opens.
- **Older servers**: When the computer cannot install or sign in for you, the step opens a terminal with the command typed in.
- **Outdated or other agents**: **Update** or selecting the agent opens its page in **Settings → Providers**. **Browse** opens the ACP Registry.
- **Desktop CLI**: Click **Add to PATH** if the `t3` command isn't yet on your shell `PATH`.
- **From a chat**: When an agent is not installed or not signed in, its banner offers **Set up**, which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Click **Start** then, or **Start without an agent** to enter the app immediately.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Phone

Choose **Set up** for iOS or Android setup options and scan the pairing QR code or use a one-time code or URL from **Settings → Sharing & access**.

## Projects and conversation import

Tess scans Claude Code and Codex session directories. Enable Pi under **Add more agents** to include its sessions.

- **Review all** lets you choose projects. Git repos active in the last 30 days with three or more conversations start selected, excluding existing projects, Codex scratch folders, and `Downloads`.
- Import picks up conversations active in the last 30 days.

### Import limits

The importer applies these bounds to each pass.

- Keep the first user prompt and the latest visible user and assistant replies, up to 200 messages. Tool activity and attachments are omitted.
- It skips malformed or empty sessions, files above 4 GiB, sessions with over 32 MiB of kept text and metadata, and sessions with more than 100,000 records.
- Each pass reads up to 100 conversations and 4 GiB per project. For more, reopen the welcome page and select the project in **Review all**. Tess skips imported sessions.
