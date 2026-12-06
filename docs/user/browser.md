# Built-in browser

Use the preview browser beside a conversation to test a dev server, annotate a page, or record a flow for the agent.

## Open and navigate

- Select **Browser** from the thread's right panel or open a running dev server from **Servers**.
- Desktop tabs for a local environment run natively. Web, mobile, and remote sessions can stream the host's headless Chromium, a first-use download of about 120 MB. Desktop tabs for a remote host can also load through the [preview tunnel](./remote-access.md#browser-on-a-remote-environment). [Browser host setup](./remote-access.md#browser-host-setup)
- Use `mod+f` to search a desktop tab. If the page captures the shortcut, use the tab's **⋮** menu.
- On macOS, links from other apps can open in Tess if you [make it your default browser](./default-browser.md).

## Profiles, viewports, and settings

Set tab defaults in **Settings → Browser**.

- Use **Browser profiles** to separate cookies and storage. Set a **Default browser profile**. Desktop can copy cookies from Chrome, Safari, Firefox, Zen, or Helium. [Import browser sessions](./browser-import.md)
- Choose a fill, freeform, phone, or tablet **Default browser viewport** with portrait or landscape rotation. Use **Default browser zoom** and **Default browser appearance** for zoom and system, light, or dark mode.
- Choose where links open with **Open links in**. Use **Search engine** to set where queries go.

## Pick elements, annotate, and record

- Pick an element or mark a region to put a context chip in the draft.
- Record from the tab toolbar. In **Settings → Browser**, set **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings**.

## Agent browser access

The agent's `preview_*` tools can open a tab, navigate, type, click, read accessibility snapshots, and capture screenshots.

- Change **Agent browser access** under **Settings → Browser** for the environment or project. The next agent session gets the new setting.
- Agent tabs float over the conversation by default. Turn off **Settings → Browser → Auto-show floating preview** to open them in the right panel.
- Choose **Take control** before using the agent's tab. Release it when the agent should resume.
