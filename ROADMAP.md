# Tess roadmap

Tess turns a coding-agent GUI into a voice-first assistant that runs on your own machines. It talks, listens, drives your
computer when you ask, and hands repo work to the coding agents you already pay for. Three rules shape every item
below:

- **Local first.** Speech, wake word and memory run on your machine. No telemetry.
- **Light.** The whole assistant, voice included, should fit in under 1 GB of RAM on a laptop.
- **Bring your own agents.** Claude Code, Codex, OpenCode and the rest keep doing the coding; Tess coordinates them.

Each item links to its issue, which holds the plan, the decisions and the proof needed to close it. Status labels on
the [issue tracker](https://github.com/Flame119052/tess/issues) are the live view; this page is the overview.

## Now

| Area | What | Issue |
| --- | --- | --- |
| Voice | Ship the voice engine inside the app: echo-cancelled capture, speaker identity, streaming speech-to-text and Kokoro speech, in one process the server owns | [#37](https://github.com/Flame119052/tess/issues/37) |
| Voice | Speech-to-text tuned to the owner's voice (a small on-device model already beats the stock one on his speech) | [#1](https://github.com/Flame119052/tess/issues/1), [#8](https://github.com/Flame119052/tess/issues/8) |
| Agent | Decide when computer use runs in the background and when it takes over the screen | [#32](https://github.com/Flame119052/tess/issues/32) |
| Agent | Tess v2: tool scopes, context injection, memory, and an eval for every piece | [#23](https://github.com/Flame119052/tess/issues/23), [#7](https://github.com/Flame119052/tess/issues/7) |
| Machines | One assistant across a Mac and a Linux server, with failover and back | [#18](https://github.com/Flame119052/tess/issues/18) |
| UI | A new design system for desktop and web | [#5](https://github.com/Flame119052/tess/issues/5) |
| Fork | Finish the rename to Tess with no data loss, and remove what the fork doesn't use | [#35](https://github.com/Flame119052/tess/issues/35), [#34](https://github.com/Flame119052/tess/issues/34) |
| Fork | Keep porting upstream T3 Code daily with an agent-run merge | [#40](https://github.com/Flame119052/tess/issues/40) |

## Next

| Area | What | Issue |
| --- | --- | --- |
| Voice | Expressive speech: Tess picks her own tone and emotion | [#33](https://github.com/Flame119052/tess/issues/33), [#6](https://github.com/Flame119052/tess/issues/6) |
| Agent | Self-improvement: what Tess may change about herself, behind which gates, measured how | [#31](https://github.com/Flame119052/tess/issues/31) |
| Security | Speaker verification that gates full permissions ("is this the owner?") | [#2](https://github.com/Flame119052/tess/issues/2), [#10](https://github.com/Flame119052/tess/issues/10) |

## Shipped, waiting on a real-hardware proof

These are in the app. Each issue stays open until a recording on real hardware shows it working end to end.

| What | Issue |
| --- | --- |
| Tess's own agent loop on the server, with traced turns | [#12](https://github.com/Flame119052/tess/issues/12) |
| Starting, tracking and reporting on coding agents in the right repo | [#14](https://github.com/Flame119052/tess/issues/14) |
| Her own Chromium, visible or headless | [#13](https://github.com/Flame119052/tess/issues/13) |
| Foreground and background computer control, including an isolated macOS Space | [#15](https://github.com/Flame119052/tess/issues/15), [#17](https://github.com/Flame119052/tess/issues/17), [#4](https://github.com/Flame119052/tess/issues/4) |
| Live Excalidraw diagrams while you talk | [#16](https://github.com/Flame119052/tess/issues/16) |
| On-device face check before sensitive actions | [#3](https://github.com/Flame119052/tess/issues/3) |
| Runtime instructions and the context injection table | [#26](https://github.com/Flame119052/tess/issues/26) |

## Want to help?

Issues labelled [`good first issue`](https://github.com/Flame119052/tess/labels/good%20first%20issue) are small and
self-contained. See [CONTRIBUTING.md](./CONTRIBUTING.md) for how to build and send a change.
