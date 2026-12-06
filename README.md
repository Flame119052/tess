# Tess

<img src="./docs/assets/tess-logotype.svg" width="144" alt="Tess wordmark" />

> **Tess is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.**

Tess is a desktop and browser interface for coding agents. It runs agents such as Codex, Claude Code, and OpenCode on the computer that holds your projects. Start a thread, follow the agent's work, and review its changes from the same workspace. You sign in with your own provider account.

## What Tess changes

- Tess removes upstream usage telemetry, analytics, and crash reporting. Your coding provider still receives the prompts you send it. Custom diagnostics export is available if you configure a receiver. [Data and privacy](./docs/fork/data-and-privacy.md)
- Tess does not use T3 Connect. Pair directly with your host over a LAN or Tailscale, or connect from the desktop app over SSH. [Remote access](./docs/user/remote-access.md)
- Nightly builds and the update feed come from this repository. [Updating Tess](./docs/user/updating.md)
- Set up voice input in **Settings → Voice**. Tess supports local transcription and optional transcription services. Dictation goes into the draft for you to review. [Voice input](./docs/user/voice-input.md)

## Install and run

Open the [Tess releases](https://github.com/Flame119052/tess/releases) and expand **Assets** on a Nightly release.

- On an Apple Silicon Mac, open the arm64 `.dmg`, drag Tess to **Applications**, and launch it.
- On Linux x86-64, download the `.AppImage`, mark it executable in your file manager, and open it. For a server without a desktop, install the CLI from the release archive. [Command-line setup](./docs/user/install.md#command-line)

Open **Settings → Providers** to set up an agent on the host. Then open a project and start a thread. [Provider setup](./docs/user/install.md#providers)

Browse the [Tess docs](./docs/README.md) for setup and everyday use. Report bugs in the [Tess issue tracker](https://github.com/Flame119052/tess/issues). For vulnerabilities, see the [security policy](./SECURITY.md).

## Credits

Built on T3 Code by T3 Tools (Theo, Julius and contributors). [Upstream source](https://github.com/pingdotgg/t3code) · [T3 Code website](https://t3.codes)

Tess is distributed under the [MIT License](./LICENSE). Upstream trademarks and branding are covered by the [T3 Tools trademark policy](./TRADEMARK.md).
