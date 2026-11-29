# Tess's fast server-side runtime

Tess answers spoken turns without going through a coding thread. Everything in this folder exists
to make one short utterance cheap to answer: the model call, the tools it can reach, the trace that
records the turn, and the session that turns belong to.

| File                         | What it owns                                                          |
| ---------------------------- | --------------------------------------------------------------------- |
| `TessRuntimeService.ts`      | The runtime itself: turns as streams, confirmations, traces, sessions |
| `TessSessionLifecycle.ts`    | The 15-minute idle window, the spoken end prompt, the close           |
| `TessSubscriptionAdapter.ts` | Turns on an already-connected provider CLI, with warm sessions        |
| `TessModelClient.ts`         | Direct model APIs (OpenAI-compatible and Anthropic)                   |
| `TessConstitution.ts`        | The voice-first system prompt, with hooks for memory and prosody      |
| `TessToolRegistry.ts`        | The tools Tess may call, and how risky each one is                    |
| `TessTraceRecorder.ts`       | JSONL logs: one line per turn, one line per session close             |
| `http.ts`                    | `/api/tess/runtime/*` routes                                          |

## Provider modes

`providerMode` in server settings picks where a turn's words come from.

- `openai-compatible` and `anthropic` call a model API directly with `baseUrl`, `apiKey`, and a
  model name.
- `subscription-cli` runs the turn on a provider instance the owner has **already connected in T3
  Code** (Claude, Codex, Cursor, Grok, OpenCode, Antigravity, Devin, Mistral Vibe, and so on),
  through that provider's own official CLI/driver. A plan subscription serves Tess with no API key.

Subscription mode never talks to a vendor endpoint itself. It has no code path that reads a token
and posts it somewhere: the only thing it can do is ask T3's provider layer to open the CLI it
already runs. That is also why `TessSubscriptionAdapter.createProviderRegistryDriver` exists — it
turns an instance id into "is this instance connected, enabled, and does it offer that model",
then hands the turn to a `TessSubscriptionCliTransport` supplied by that provider's driver. With no
transport registered, subscription turns fail loudly with `transport_unavailable` instead of
silently reaching for something else.

### What a subscription turn is told

A coding agent's prompt is wrong for a voice assistant: repository maps, file-editing rules, shell
instructions, and a tool manifest full of patch and grep tools all make Tess answer as an agent and
not as Tess. So the adapter sends **only**:

1. the short voice-first constitution from `TessConstitution.ts` (plus any override), and
2. Tess's own tool manifest — `- name: when to call it` lines.

`selectTessSubscriptionTools` drops coding-agent tools (`apply_patch`, `bash`, `read_file`,
`write_file`, `grep`, `glob`, `web_fetch`, and friends) before the manifest is built, and
`buildTessSubscriptionPrompt` composes the two parts. The adapter owns both steps, so no caller can
pass a longer prompt through. Because the prompt is keyed by an FNV-1a hash of its text plus the
manifest, a warm session is reused only while the prompt and model are unchanged.

### Warm sessions

One CLI process is kept warmed per active Tess session id:

- **on startup**, so the first spoken turn after a restart is not the one that pays for a cold CLI;
- **on reuse**, because a turn streams on the running session (`session.stream({ text })`) instead
  of starting a process;
- **after a close**, because ending a Tess session closes the CLI session and immediately warms a
  fresh one, so the next conversation inherits nothing from the last.

`subscription.warmSessionCount` in the runtime status reports how many sessions are warm, and
`subscription.detail` says why a configured instance cannot serve turns when it cannot.

## The 15-minute session lifecycle

A single Tess session that lives forever collects context it does not need and gets slower and
vaguer as it goes. So a session idles out after **15 minutes** (`inactivityTimeoutMs`, default
`900_000`) unless its owner pins it open.

```
                    activity
        ┌───────────────────────────────┐
        │                               ▼
   ┌─────────┐  idle 15 min   ┌──────────────────────┐
   │ active  │──────────────▶ │ awaiting_end_decision │
   └─────────┘                └──────────────────────┘
        ▲                          │            │
        │  "keep" / action:keep    │            │ 25 s with no answer
        └──────────────────────────┘            │ ("grace_expired")
                                                ▼
                                           ┌────────┐
                                           │ ended  │
                                           └────────┘
       maintainSession: true skips the countdown entirely
```

State, in `TessSessionStatus.session`:

| State                   | Meaning                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `active`                | Counting down. `idleMs` is time since the last word.                    |
| `awaiting_end_decision` | "session_end_prompt" was spoken; `promptExpiresAt` is when it gives up. |
| `ended`                 | Closed. History cleared, a fresh session warmed, a close trace written. |

1. Fifteen quiet minutes (no turn, no spoken word, no API activity) publish `session_end_prompt`
   with a line Tess speaks: _"We've been quiet for 15 minutes. Alright if I end this session and
   start fresh next time?"_
2. The owner may answer `POST /api/tess/runtime/session/respond` with `action: "keep" | "end"`, or
   with `utterance` — the words the voice client heard. Spoken replies are read by
   `interpretTessSessionReply` in `@t3tools/shared/tessSessionReply`, the same function the client
   uses, so the two never disagree. `"keep"` re-opens the window; `"keep this session open"` also
   pins it.
3. With no answer inside `endPromptGraceMs` (default `25_000`), the session ends on its own
   (`grace_expired`): history is cleared, the warm CLI session is replaced, and a `session_close`
   line lands in `sessions.jsonl` beside the turn traces.

Pinning is an explicit owner choice: `POST /api/tess/runtime/session/maintain` with
`maintainSession: true` ("keep this session open", "maintain this session"), or
`maintainSession: false` ("you can wrap up when idle"). A pinned session gets no timer at all, so it
never prompts and never ends on inactivity.

Timers are forked into the lifecycle's own scope, not the caller's, so a turn finishing cannot take
the countdown with it. Every step is guarded by a per-session generation counter, a stale timer
cannot act on a newer window, and `noteActivity` is cheap enough to call on every turn.

## Routes

| Route                                | Method | Purpose                                       |
| ------------------------------------ | ------ | --------------------------------------------- |
| `/api/tess/runtime/status`           | GET    | Runtime, subscription, and session state      |
| `/api/tess/runtime/turn`             | POST   | One turn, streamed as server-sent events      |
| `/api/tess/runtime/confirm`          | POST   | Approve or refuse a destructive tool call     |
| `/api/tess/runtime/abort`            | POST   | Barge-in                                      |
| `/api/tess/runtime/reset`            | POST   | Forget a session's history                    |
| `/api/tess/runtime/traces`           | GET    | Recent turn traces                            |
| `/api/tess/runtime/session/maintain` | POST   | Pin or release the idle window                |
| `/api/tess/runtime/session/respond`  | POST   | Answer the end-of-session prompt              |
| `/api/tess/runtime/session/events`   | GET    | `session_end_prompt` / `session_ended` as SSE |

All of them authenticate like the rest of `/api` and need the orchestration-operate scope, which
every client that can start a turn already holds.

## Extension points

These are the seams to grow Tess without rewriting what is here.

- **Memory and personality** — `buildTessSystemPrompt` already takes `memoryContext` and
  `personalityContext`; nothing else has to change to fill them in. Pass them through
  `subscriptionSessionRequest` too, and remember the prompt hash changes when they do, which
  reopens the warm session once.
- **Prosody** — `emotionCue` rides the direct-API system prompt. Subscription sessions are warmed
  against a stable prompt, so a per-turn cue would mean a per-turn CLI restart; put prosody in the
  speech layer (TTS speaking style) instead of the agent prompt.
- **A new provider CLI** — implement `TessSubscriptionCliTransport` for that driver and register it
  with `createProviderRegistryDriver({ resolveInstance, transport })`. Nothing in the adapter or the
  runtime needs to know which CLI it is.
- **Different idle policy** — `inactivityTimeoutMs` and `endPromptGraceMs` are settings, not
  constants. `TessSessionLifecycle.layerWithConfig` takes an arbitrary config effect, which is what
  the tests use to drive a fake clock.
- **New session policy** (per-session pins in a database, more than one live session per client) —
  `TessSessionLifecycle` is the only place that knows about windows; the runtime treats it as an
  oracle.
- **New tools** — register in `TessToolRegistry`. A tool whose name is in
  `CODING_AGENT_TOOL_NAMES` is dropped from the subscription manifest by design; everything else
  reaches the CLI automatically.
- **Trace-based training** — turn traces and `sessions.jsonl` closes are both JSONL in the same
  state directory, ready for SFT and skill distillation.

## Tests

Deterministic by construction: a fake CLI driver and `TestClock`, no real sleeps and no network.

- `TessSubscriptionAdapter.test.ts` — prompt stripping, warm-session reuse, model change reopening,
  close and re-warm, registry driver errors, status.
- `TessSessionLifecycle.test.ts` — the prompt at 15 minutes, the grace window, pins, keep, end,
  spoken replies, per-session windows.
- `TessRuntimeService.test.ts` — a subscription turn end to end, warm reuse across turns, the idle
  close clearing history and warming the next session, the close trace.
- `http.test.ts` — the session routes, their refusals, and the event stream.
- `packages/shared/src/tessSessionReply.test.ts` — how spoken answers are read.
