# Appearance and themes

Use Appearance to set themes, math rendering, motion, and custom CSS for each device or browser.

## Switch themes and appearance

- **Web and desktop.** Choose a theme and light, dark, or system appearance in **Settings → Appearance**. Choose a light or dark preview on a theme card to assign a different theme to each mode.
  - Open the theme picker with `Cmd+Option+A` on macOS, `Ctrl+Alt+A` on Windows or Linux, or **Change theme** in the command palette.
  - Cycle System, Light, and Dark with `Cmd+Option+Shift+A` on macOS, `Ctrl+Alt+Shift+A` on Windows or Linux, or **Change appearance**.
- **Mobile.** Use **Settings → Appearance** for mobile themes and the device's own text, code, and terminal preferences. Mobile keeps them independent of environment themes.
  - On Android 12+, **Material You** pulls colors from your wallpaper (configurable separately for light and dark), and **Material You Layout** controls Material You shapes and spacing independently of the theme.

To replace the desktop interface with your own build or try live edits, see [Custom frontends on desktop](./custom-frontends.md).

## Composer context

Before you send the first message in a Git project, the composer shows the branch and worktree controls. Enable **Settings → Appearance → Composer context** on desktop or web to keep them visible.

## Math

<<<<<<< HEAD
Enable **Settings → Appearance → Render math** per device to typeset LaTeX in messages and Markdown previews on web, desktop, or mobile.
=======
Turn on **Settings → Appearance → Render math** (per device) to render LaTeX in agent replies and Markdown previews on web, desktop, and mobile.
>>>>>>> 3f3643b93ee62e1eb509270f9c280890fb3fca96

- Supports `$…$`, `$$…$$`, `\(…\)`, `\[…\]`, and fenced `math` blocks outside of code.
- Currency like `$5 and $10` stays plain text; use `\$` to escape other literal dollar signs.
- Copying a formula or exporting a table preserves the raw TeX. The composer and sent prompts do not typeset math.

## Motion

The sidebar, right panel, and terminal drawer open without a transition by default. Choose a duration from 0 to 400 ms in **Settings → Appearance → Panel animations**. OS reduced motion takes precedence.

## Custom themes

On web and desktop, choose **Create theme** in **Settings → Appearance** to edit a palette, import a Tess or VS Code theme, or export your theme as JSON. An imported VS Code theme also colors code with its syntax colors.

### Custom CSS

Use the theme editor's **Custom CSS** for rules outside the palette. Tess saves and exports the rules with the theme.

- Use `.dark` or `:root:not(.dark)` to target one appearance.
- Target `data-slot` and other `data-` attributes (such as `[data-chat-header]` or `[data-slot="button"]`) rather than class names, which change between releases.
- External resource loading (`@import`, `image-set()`, and non-`data:`/`#id` `url()`) is blocked for security. Use a [background image](#background-image) for full-size images.
- **Recovery**: If custom CSS hides something you need, run `tess theme set t3-chat` on the server or press `Cmd+Option+A` / `Ctrl+Alt+A` to switch themes.

### Ask an agent

A **Full access** agent on the server can publish an [environment theme](#environment-themes) and switch connected web and desktop clients to it. Ask it to select a built-in theme to undo.

## Environment themes

A browser gets its theme from the environment serving the web app. Desktop gets it from the local environment or [local background service](./background-service.md) if its built-in environment is off. A paired remote host does not change the client's theme.

Pick a theme in **Settings → Appearance** to follow its updates on the server. Use **Duplicate** for a copy you can edit independently.

Manage the server default from the CLI:

```bash
tess theme set nightfall   # Set default and switch connected/reconnecting clients once
tess theme clear           # Remove the default without changing current client themes
tess theme show            # List the default and all published themes
```

### Publish a theme

Put exported JSON in `~/.tess/userdata/themes/` or in `themes/` under the custom state directory. The file name supplies the ID, so `nightfall.json` is selected with `tess theme set nightfall`. Avoid `system`, `light`, `dark`, and built-in IDs.

Tess fills in the remaining tokens if you supply a minimal palette.

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Include a `css` string for [custom CSS](#custom-css). Save to a temporary file, then rename it so clients always read a complete file.

### Background image

Put a JPEG, PNG, or WebP of up to 16 MB beside the theme JSON, or ask an agent to do it. Match the base names, such as `nightfall.jpg` and `nightfall.json`. The theme CSS can use the image like this.

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

To clear the background, remove the image file.
