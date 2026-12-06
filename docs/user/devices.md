# Devices

Open a device beside your thread to watch or control an iOS simulator, Android emulator, or physical Android device. Agents can use `device_*` and `agent-device`.

## Open a device

Choose **Device** in a project thread's right panel. First-time setup starts the hub, checks iOS and Android tools, and asks whether agents may use devices.

- Start a stopped device or attach to one already running. Use **+ → Device** to add another.
- Use the stream to click, drag, or type. The toolbar has Home, Back, Recents, rotate, power, **3D view**, folding controls on foldables, **Tools**, and **Float device over chat**.
- **Tools drawer.** Inspect the foreground app or change dark mode, text size, accessibility overlays, permissions, and mock location. On iOS you can test notifications or VoiceOver. Android offers orientation and network toggles.
- Close the tab to end streaming while leaving the device running. Disable **Settings → Devices → Use devices** to stop helpers.

## Host prerequisites

Install the tools on the environment or the separate SSH or Simlock host where devices actually run.

- **iOS Simulators**: macOS with Xcode.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

After installing the SDK or editing `PATH` or `SERVE_EMU_FFMPEG`, restart the environment server.

## Agents and devices

Turn on **Settings → Devices → Agents can use devices** and restart active agent sessions. The first iOS tap builds a test runner once on that host, which takes about two minutes.

On desktop and web, agent-opened devices float over chat by default. Turn off **Settings → Browser → Auto-show floating preview** to use the right panel. On mobile, use the device button above the composer to watch or interact.

## Remote connections

Live video reaches you through the environment server over LAN, Tailscale, or HTTPS. The client needs HTTPS or `localhost` for video. Plain remote HTTP uses still images on iOS and disables Android video except for Expo Simulators.

## SSH device hosts

To use a device on a separate macOS or Linux machine, configure it as an SSH source.

1. Choose **Machine over SSH** in **Settings → Devices → Add source** and enter an alias or `user@host`. Tess uses the server's SSH config and keys, so it cannot prompt for a password.
2. Use **Test connection** to check SSH, Node.js 22.12 or later, npm, and SDK tools. Android emulators on an SSH host need the full SDK tools and `ffmpeg`.
3. List devices to install the pinned helpers on the SSH host.

A simulator's `localhost` is its own host. Forward the port or use a reachable address to open a dev server such as Metro.

## Simlock hosts (alpha)

For a [Simlock](https://incubator.callstack.com/simlock/) pool, use commit `6316e10` or later from `main` with `capabilities.stream.enabled` and `capabilities.input.enabled`.

1. Enable **Settings → Labs → Simlock device hosts (alpha)** and **Settings → Devices → Use devices**.
2. Select **Add source → Simlock pool** over HTTPS or Tailscale. Create an agent token with `simlock --gateway token create --role agent` and give each Tess server a separate token. Treat it as worker shell access.
3. Choose **Return device to the pool** when closing to wipe the device and release its lease. The UI has no toolbar tools, rotation, or screenshots for these devices. An agent can access them through `device_open`.

## Device tool updates

Tess manages device hub and `agent-device` versions on the server and SSH hosts. See **Settings → Devices → Check versions**, then update the remote Tess server to get newer tools.
