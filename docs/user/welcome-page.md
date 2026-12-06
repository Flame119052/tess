# Welcome page

On first launch, the Welcome page helps you set up a provider, import projects and conversations, and pair a phone. You can start work once one provider is ready.

- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects and their threads**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.

## Agents

Detected providers appear first, with ready agents at the top. **Add more agents** shows the others.

- **Turn on** enables a disabled provider and verifies install and sign-in.
- For Claude Code, **Install** or **Sign in** opens a terminal for the vendor's setup. Settings can continue to offer **Update now**.
- **Set up** for Codex offers ChatGPT sign-in or an existing CLI login.
- Select an agent or **Update** to open its provider card. Use **Browse** for the ACP Registry.
- On desktop, choose **Add to PATH** if the shell cannot find `tess`.

Select **Start** once an agent is ready, or **Start without an agent** to open the workspace now. Checked projects import either way.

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
