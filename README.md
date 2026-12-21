# Tess

<img src="./docs/assets/tess-logotype.svg" width="144" alt="Tess wordmark" />

> **Tess is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.**

Tess is a voice-first assistant built into a desktop and browser app for coding agents. Ask her out loud to check on your threads, open a page, draw a diagram, or start an agent on the right repo. The coding itself is done by the agents you already use, such as Codex, Claude Code and OpenCode, running on the computer that holds your projects. You sign in with your own provider accounts, and nothing about you is sent to us.

Contributions are voluntary. Tess offers no payment for issues unless a maintainer explicitly announces a reward. References to another project’s rewards apply only to that project.

## What Tess adds

- **An assistant with her own agent loop.** Tess runs on the server, keeps a traced record of every turn, and uses tools: list and read threads, start and steer coding agents, browse in her own Chromium, and draw live Excalidraw diagrams while you talk.
- **Computer use, safely.** She can work in the background in an isolated macOS Space without touching your cursor, or take over the screen when you ask. Sensitive actions can require an on-device face check.
- **Local voice.** Speech-to-text runs on your machine. A full voice engine with echo-cancelled capture, speaker identity and Kokoro speech is being moved into the app. See the [roadmap](./ROADMAP.md).
- **Light by design.** The goal is the whole assistant, voice included, in under 1 GB of RAM.

## What Tess changes from T3 Code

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

## Roadmap and contributing

The [roadmap](./ROADMAP.md) shows what's being built now, next, and what's shipped but still waiting on proof. Contributions are welcome: start with [CONTRIBUTING.md](./CONTRIBUTING.md) and the [`good first issue`](https://github.com/Flame119052/tess/labels/good%20first%20issue) label.

## Credits

Built on T3 Code by T3 Tools (Theo, Julius and contributors). [Upstream source](https://github.com/pingdotgg/t3code)

Tess is distributed under the [MIT License](./LICENSE). Upstream trademarks and branding are covered by the [T3 Tools trademark policy](./TRADEMARK.md).
