# Contributing to Tess

Thanks for wanting to help. Tess is a fork of [T3 Code](https://github.com/pingdotgg/t3code) that adds a local,
voice-first assistant on top of a multi-agent coding GUI. Issues, ideas and pull requests are all welcome.

Contributions are voluntary. Tess offers no payment for issues unless a maintainer explicitly announces a reward. References to another project’s rewards apply only to that project.

## Where to start

- Read the [roadmap](./ROADMAP.md) to see what's being built and why.
- Pick an issue labelled [`good first issue`](https://github.com/Flame119052/tess/labels/good%20first%20issue) or
  [`help wanted`](https://github.com/Flame119052/tess/labels/help%20wanted), and comment that you're taking it.
- For anything bigger, open an issue first so we can agree on the approach before you write code.

Labels tell you where an issue sits: `area:*` (tess, voice, upstream, machines), `kind:*` (bug, feature, idea, chore)
and `status:*` (next, doing, blocked, needs-proof).

## Build and run

Follow the [development runbook](./docs/operations/00_development.md). In short: install
[Vite+](https://viteplus.dev), run `vp i`, then `vp run dev`.

Before you open a pull request:

- `vp run check:changed` passes.
- Tests cover the change: see [testing](./docs/internals/15_testing.md).
- Anything a user sees gets a screenshot or short recording in the PR.

## How changes are judged

- **One problem per pull request.** If a problem is too big for one pass, ship the first slice and open an issue for
  the rest.
- **Smallest change that makes the right behavior obvious.** No new machinery for its own sake.
- **Local first and light.** No telemetry, nothing that phones home by default, and watch RAM: the whole assistant
  should stay under 1 GB.
- **Every surface.** Web, desktop and the server; say which ones you checked. [AGENTS.md](./AGENTS.md) has the full
  checklist, and coding agents should read it too.
- Conventional commit titles in plain words, such as `fix(voice): wake word no longer fires on music`.

## Upstream

Changes that belong in T3 Code itself are better sent to [upstream](https://github.com/pingdotgg/t3code). Tess pulls
upstream in every day ([#40](https://github.com/Flame119052/tess/issues/40)), so they reach Tess too.

## Security

Don't open public issues for vulnerabilities. Use GitHub's private vulnerability reporting; see the
[security policy](./SECURITY.md).

## License

Tess is MIT-licensed. By contributing you agree your work is released under the same [license](./LICENSE). T3 Code's
name and branding belong to T3 Tools; see [TRADEMARK.md](./TRADEMARK.md).
