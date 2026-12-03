# Tess's fast server-side runtime

Tess answers spoken turns without going through a coding thread. Everything in this folder exists
to make one short utterance cheap to answer: the model call, the tools it can reach, the trace that
records the turn, and the session that turns belong to.

| File                         | What it owns                                                          |
| ---------------------------- | --------------------------------------------------------------------- |
| `TessRuntimeService.ts`      | The runtime itself: turns as streams, confirmations, traces, sessions |
| `TessSessionLifecycle.ts`    | The 15-minute idle window, the spoken end prompt, the close           |
| `TessSubscriptionAdapter.ts` | Turns on an already-connected provider CLI, with warm sessions        |
| `TessBrainService.ts`        | The connected-provider catalog and Tess's persistent brain selection  |
| `TessConnectorService.ts`    | Provider-independent MCP connectors, scopes, credentials, and events  |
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

## Tess's brain

`TessBrainService` reads T3's connected provider instances, marks whether Tess can use each one,
and lists the text-generation models a usable instance offers. `GET /api/tess/runtime/brain`
returns that catalog and the effective brain. `POST /api/tess/runtime/brain` saves a new one.

Claude Haiku 5.5 (`claude-haiku-5-5`) is only the automatic starting preference. Once the owner
saves a provider and model, that pair is authoritative for later turns. A turn cannot override it.
Saving a brain changes the warm-session key, so the next turn opens a clean provider session.

## Connectors

Tess-owned connectors are MCP server records in server settings, not entries inside one provider
CLI's configuration. `TessConnectorService` owns add, authorize, scope, list, enable, disable, and
remove. It exports only enabled and authorized connectors as provider-neutral `ProviderTessMcpServer`
values, and `TessSubscriptionAdapter` attaches those values to whichever official provider session
serves the turn.

Credential material uses T3's settings secret storage. Client responses carry only presence
markers such as `env.BRAVE_API_KEY: true` and `authConfigured: true`. Literals and secret references
resolve only when the MCP transport is built. They never enter the system prompt. Changing a
connector, its scope, or a resolved credential changes the warm-session hash, so the next turn opens
a clean provider session.

The first recipes use existing MCP servers:

| Recipe         | Transport | Capabilities     | Required credential | Scope control                |
| -------------- | --------- | ---------------- | ------------------- | ---------------------------- |
| `filesystem`   | stdio     | `read`, `write`  | none                | explicit filesystem roots    |
| `github`       | http      | `read`, `search` | bearer `token`      | optional MCP `toolAllowlist` |
| `brave-search` | stdio     | `read`, `search` | `BRAVE_API_KEY`     | optional MCP `toolAllowlist` |

Calendar, mail, and notes can already be added as custom stdio or HTTP MCP connectors. They do not
have first-party recipes yet because each service needs a product-specific authorization choice.
A custom connector declares its credential keys, optional MCP `toolAllowlist`, and capabilities.
`remove` is the reverse action for every connector and publishes `connector_removed`.

## Official provider configuration

Tess does not patch, wrap, or spoof a provider CLI. Each driver starts the official interface T3
already uses and passes documented options.

### Claude Code

`ClaudeTess.ts` uses the official
[TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). The lean profile uses
these documented controls:

- `tools: []` and `skills: []` remove built-in coding tools and discovered skills.
- `systemPrompt: { type: "custom", prompt, snapshot: true }` replaces the coding-agent prompt, as
  described in [Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts).
- `settingSources: []` disables user, project, and local settings files, as described in
  [Use Claude Code features](https://code.claude.com/docs/en/agent-sdk/claude-code-features).
- `mcpServers` attaches Tess connectors, `strictMcpConfig: true` ignores other MCP sources, and
  `alwaysLoad: true` keeps connector tool schemas available.
- `permissionMode: "default"` and `canUseTool` enforce connector server and tool scopes.
- `includePartialMessages: true` streams partial tokens and `promptSuggestions: false` skips an
  extra post-turn model call.

One limit remains: endpoint-managed or server-managed Claude policy can still load when Anthropic
says it applies. Tess cannot disable that policy through `settingSources`.

### Codex

`CodexTess.ts` uses the official [Codex app-server](https://learn.chatgpt.com/docs/app-server)
`thread/start` and `turn/start` protocol. The thread parameters are defined in OpenAI's
[app-server protocol source](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/thread.rs).
The lean profile uses these documented controls:

- `approvalPolicy: "never"`, `sandbox: "read-only"`, and `ephemeral: true` prevent coding writes,
  approval prompts, and stored thread history.
- `baseInstructions` carries Tess's prompt and `developerInstructions: ""` clears developer
  instructions.
- `serviceName: "tess"` and `sessionStartSource: "startup"` describe the integration and process
  lifetime.
- `config.web_search: "disabled"` and `config.project_doc_max_bytes: 0` remove the hosted search
  tool and project-document loading, as described in the
  [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).
- Feature config disables apps, hooks, shell, image viewing, multi-agent tools, goals, remote
  plugins, skill dependency installation, bundled skills, and skill instructions.
- `features.mcp_lazy_stdio_startup: true` starts eligible stdio MCP servers on first use.
- `config.mcp_servers` attaches Tess connectors. Codex supports per-server `enabled_tools`, so Tess
  passes connector tool scopes through, as described in [Model Context Protocol](https://learn.chatgpt.com/docs/extend/mcp).

### ACP providers

`packages/provider-acp-registry/src/server/tess.ts` uses T3's existing ACP session runtime. ACP's
[initialization contract](https://agentclientprotocol.com/protocol/v2/initialization) defines MCP
capability negotiation, and its [session setup contract](https://agentclientprotocol.com/protocol/v1/session-setup)
defines stdio and HTTP MCP server shapes.

Tess resolves stdio connector commands to absolute executables, validates the provider's advertised
stdio or HTTP MCP capability, applies the requested model through ACP config options or the session
model API, and cancels permission requests. ACP does not expose an official per-server MCP tool
allowlist, a replacement system prompt, or a standard switch that removes a provider's built-in
tools. Tess rejects scoped connectors for ACP instead of exceeding the scope silently.

### Lean startup measurement

`apps/server/scripts/tess-claude-smoke.ts` is manual-only. It is not part of the test suite. Run it
from `apps/server` with:

```sh
node scripts/tess-claude-smoke.ts --iterations=3
```

The script alternates lean and default order, uses a fresh temporary directory for each sample, and
prints session-open, first-token, first-sentence, and total times as JSON. `TESS_SMOKE_MODEL`,
`TESS_SMOKE_PROMPT`, `TESS_SMOKE_PROFILE`, and `TESS_SMOKE_ITERATIONS` override the defaults.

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

| Route                                    | Method   | Purpose                                             |
| ---------------------------------------- | -------- | --------------------------------------------------- |
| `/api/tess/runtime/status`               | GET      | Runtime, subscription, and session state            |
| `/api/tess/runtime/brain`                | GET/POST | Read the brain catalog or save the persistent brain |
| `/api/tess/runtime/turn`                 | POST     | One turn, streamed as server-sent events            |
| `/api/tess/runtime/confirm`              | POST     | Approve or refuse a destructive tool call           |
| `/api/tess/runtime/abort`                | POST     | Barge-in                                            |
| `/api/tess/runtime/reset`                | POST     | Forget a session's history                          |
| `/api/tess/runtime/traces`               | GET      | Recent turn traces                                  |
| `/api/tess/runtime/session/maintain`     | POST     | Pin or release the idle window                      |
| `/api/tess/runtime/session/respond`      | POST     | Answer the end-of-session prompt                    |
| `/api/tess/runtime/session/events`       | GET      | `session_end_prompt` and `session_ended` as SSE     |
| `/api/tess/runtime/connectors`           | GET/POST | List connectors and recipes, or add a connector     |
| `/api/tess/runtime/connectors/events`    | GET      | Connector lifecycle events as SSE                   |
| `/api/tess/runtime/connectors/authorize` | POST     | Store connector credentials                         |
| `/api/tess/runtime/connectors/scope`     | POST     | Change capabilities, roots, or the tool allowlist   |
| `/api/tess/runtime/connectors/enabled`   | POST     | Enable or disable a connector                       |
| `/api/tess/runtime/connectors/remove`    | POST     | Disconnect and remove a connector                   |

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
- **New connector recipes.** Add a catalog entry in `packages/contracts/src/tessRuntime.ts` and a
  builder in `TessConnectorService`. Custom stdio and HTTP connectors need no recipe.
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
- `TessBrainService.test.ts` covers automatic defaulting, explicit brain persistence, provider and
  model validation.
- `TessConnectorService.test.ts` covers recipes, custom connectors, secret resolution, scopes,
  events, removal, and MCP export.
- `http.test.ts` covers runtime, brain, session, connector, reset, trace, refusal, and event routes.
- `packages/client-runtime/src/tess/runtime.test.ts` covers every client helper against its route.
- `packages/shared/src/tessSessionReply.test.ts` — how spoken answers are read.
