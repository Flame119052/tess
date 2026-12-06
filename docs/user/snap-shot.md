# SnapShots

Attach a desktop window to your draft so the agent can inspect the screenshot, app name, window title, and any accessibility text or controls that the app exposes.

SnapShots starts off disabled. Desktop supports it on macOS, Windows, and Wayland Linux. X11 is unsupported.

## Setup and usage

1. Turn on **Settings → SnapShots** and complete the setup for your platform.
   - **macOS**: Requires Screen Recording (and Accessibility only if **Include app text** is enabled).
   - **Windows**: No extra permissions required.
   - **Linux (Wayland)**: Uses a compositor-specific helper/extension (see below).
2. Focus the window and press the shortcut. On macOS and Windows, the default is both Shift keys together. Tess comes forward with the capture in your active or a new draft.

- Use **Include app text** in SnapShots settings to choose whether to include accessibility data. Apps can omit document or terminal text. Slow apps fall back to a screenshot.
- Toggle sound, flash, and animation separately in Settings.
- Change the shortcut to a modifier pair or chord on macOS or Windows. Linux requires a chord.

## Linux Wayland desktops

- Run the per-user GNOME extension setup. Sign out and back in once, or remove it through GNOME Extensions.
- Install the bundled helper. Set keys in **System Settings → Keyboard → Shortcuts**. Remove it through **Manage capture → Access → Advanced**.
- Review the exact binding the helper proposes to back up and reload in your Hyprland or Omarchy config. Approve screen sharing if prompted.
- With `gdbus` installed, preview and validate the binding before the helper adds it to the Niri config.
- Other Wayland desktops use the screenshot portal or a manual picker without accessibility data. XWayland windows inside a Wayland session are supported.
