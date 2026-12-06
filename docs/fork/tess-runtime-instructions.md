# Tess runtime instructions, context injection, deep recall, and learned proactivity

This document records the production runtime instructions, per-turn context injection policy, deep-recall rules, and dream-consolidated proactivity meter for Tess in Krish's T3 Code fork.

## Plain-English overview

Tess is designed to feel like Jarvis: fast on voice, aware of what is happening, quiet until she has something genuinely useful to say, and personal without ever announcing that she is reading from a memory store.

Three structural choices keep her fast and reliable:

1. **Cached static prefix, tiny per-turn slice.** The fixed runtime instructions and stable tool list sit at the top of the system prompt so prompt caching hits every turn. Only a tight, budgeted per-turn context block (`<untrusted_context>`) sits below them.
2. **History stays in the session; fresh sessions get a handoff.** Within an active session, conversation history remains in the model's session and the per-turn slice sits on top of it (deduplicated against the recent window). A fresh session receives the previous session summary and the latest dream briefing.
3. **Fast path first, deep recall on demand.** Most voice turns are answered immediately from the session and the small injected slice with zero tool calls. When Tess judges that slice is missing older history, activity beyond the two-line `Now` header, entity history, or another project's rules, she speaks a quick 2–5 word acknowledgement on voice ("Let me check.", "One second.") so audio starts immediately, then calls one of her deep-recall tools.

---

## Final runtime instructions

[Tess's runtime instructions](../../packages/tess-kernel/src/context/RuntimeInstructions.ts) keep safety rules separate from voice, tone, recall, and workflow defaults. [The shared precedence note](../../packages/provider-core/src/server/orchestrationInstructions.ts) defines the order for Tess and T3 coding agents. A request about how to respond can apply to one turn or the current session. Verification and confirmation still follow the runtime's policy.

Runtime code appends one stable line with the tools registered for the session (`Tools available in this turn: ...`) inside the cached prefix, followed by dynamic per-turn blocks (`<untrusted_context>`, optional acoustic tone cue, optional non-owner speaker boundary).

---

## Context injection table

Source of truth: [`DEFAULT_CONTEXT_POLICY`](../../packages/tess-kernel/src/mind/ContextPolicy.ts) and [`TESS_RUNTIME_INJECTION_TABLE`](../../packages/tess-kernel/src/context/RuntimeInstructions.ts).

Total per-turn context caps: **640 bytes on voice** (~160 tokens worst-case; typical turn ~350–450 bytes), **2,400 bytes on text** (~600 tokens max).

| Slot                                                | When it loads                     | Priority | Voice cap | Text cap | Gate / threshold                              | Deduplication & staleness                                             |
| --------------------------------------------------- | --------------------------------- | -------: | --------: | -------: | --------------------------------------------- | --------------------------------------------------------------------- |
| **Static runtime instructions**                     | Session start (cached prefix)     |        — |    cached |   cached | Always on                                     | Exact prefix hash for provider prompt caching                         |
| **The `Now` block**                                 | Every turn (fresh activity)       |      100 |     100 B |    220 B | Freshness only                                | 15m half-life; two-line header only (never full timeline)             |
| **Tess's own state**                                | Every turn                        |       97 |      90 B |    140 B | Always on                                     | 10m decay to dry baseline; re-appraised per outcome                   |
| **The scene**                                       | Every turn (from the voice stack) |       95 |     100 B |      0 B | None; the voice stack decides                 | One scene per turn, replaced wholesale; **reserved** while empty      |
| **Pending notifications**                           | Boundary or on request            |       96 |     100 B |    240 B | Notable, ≥ 0.70 importance, max 2             | Dedupe key; 24h expiry; requires reason + source                      |
| **Stated preferences**                              | Every turn (relevant)             |       92 |     150 B |    480 B | ≥ 0.55 relevance, max 3 (140 B / 240 B each)  | Guaranteed voice floor; key supersession; 90d inferred decay          |
| **Profile card**                                    | Every turn                        |       90 |     120 B |    420 B | Always on (owner only)                        | Exact revision; never duplicated into memories; 90d inferred decay    |
| **Session summary**                                 | Fresh session start only          |       88 |     120 B |    320 B | First turn (`messages.length === 0`)          | Session ID + 0.60 trigram dedupe; 72h staleness                       |
| **Krish's emotional state**                         | Every turn (notable voice cue)    |       86 |      70 B |    120 B | Notable vs his own prosody baseline           | Latest utterance only; 10m staleness; cues only, never diagnosis      |
| **Relevant memories**                               | Every turn (adaptive)             |       84 |     240 B |  1,500 B | ≥ 0.50 relevance, up to 8 (75 B / 150 B each) | ID + marginal value + 0.60 trigrams + 7d supersession; 180d half-life |
| **Project memory**                                  | Every turn (relevant)             |       82 |     120 B |    600 B | ≥ 0.55 relevance, max 2                       | Project ID + text; project facts only, never personal                 |
| **Knowledge graph facts**                           | Every turn (relevant)             |       75 |      80 B |    260 B | ≥ 0.50 relevance, max 4                       | Entity ID + 0.60 trigrams; invalidated facts excluded                 |
| **Delegation skills**                               | Every turn (text only)            |       70 |       0 B |    260 B | ≥ 0.50 relevance, max 1                       | Text turns only                                                       |
| **Dream briefing**                                  | Fresh session start only          |       65 |     100 B |    300 B | First turn after a dream ran                  | 36h TTL; proactivity shift line is **text only**                      |
| **Activity timeline, full archive, entity history** | On demand (tool)                  |        — |       0 B |      0 B | Tess's judgment                               | Live SQLite / `.tess/memory.md` query via deep-recall tools           |

### Adaptive retrieval: how many memories a turn gets

There is no fixed k. Each turn runs three stages, and only the first can run long:

1. **Gather, off the critical path.** While Krish is still speaking (or typing, when the client sends drafts), `POST /api/tess/mind/prewarm` takes just `{"text": "<the partial transcript>"}` and runs query understanding and a wide scan, then parks the pool in a small cache keyed by mode, subject and the whole policy. The key means a tuned knob or a different mode can never reuse a stale result. The voice side sends it debounced while he talks, so it is one session slot: the newest partial replaces the one before it, and a warm that no turn claims inside 20 s is discarded rather than reused by a later utterance.
2. **Warm the brain too.** The same call asks the voice coordinator's runtime for a warm session, so the model Tess is set to starts its turn context and, where the provider has one, its prompt cache from the partial. `KernelClient.prewarm` in the voice lab sends it with the orchestrate-scope bearer token; the brain half runs behind the response under a hard deadline, so a spoken turn never inherits a cold CLI.
3. **Select.** The final text re-ranks that pool and keeps items while they earn their bytes: a calibrated relevance floor gates entry, a new item must beat the marginal-value cutoff over what is already chosen, and near-duplicates are dropped. Selection is capped by the slot that will hold its output, so it never gathers what the plan would discard. `selectMemories` in [`AdaptiveRetrieval.ts`](../../packages/tess-kernel/src/mind/AdaptiveRetrieval.ts).
4. **Plan under a deadline.** `planContext` gets whatever stage 2 produced, inside `voice: 30 ms`, `text: 150 ms`. When the budget expires the turn keeps what is ready and never waits; a warm hit skips stage 1 and 2's scan entirely.

Query understanding runs where it pays: a pronoun or a fragment borrows content words from the last few turns, a named entity pulls in the entities the knowledge graph links to it, and a period the turn names ("last week") becomes a retrieval window.

Two voice-system constraints hold now that there is no wake word:

- **Prewarming is read-only and logs nothing.** It runs on a partial transcript that may be overheard speech, so it reads the index and fills an in-memory cache. No event, memory, review or feedback row is written, and it takes no session start. The service-level suite asserts the event log, the review journal, the injection journal and the memory index are unchanged across a prewarm.
- **Feedback is only for turns aimed at Tess.** `ingestTurn` takes `aimedAtTess`; a turn that was not aimed at her is never judged, and it clears any pending injection snapshot rather than leaving one behind. Overheard speech may be read to understand the scene, and is never scored as if a reply had used or missed a memory.

Pool sizes: voice 16 (no reranker, 640 B, at most 4 items), text 40 reranked by the local cross-encoder out of a 60 ceiling (the pool that scored .800 on LoCoMo). Both were tuned on the sealed real-thread dev split; the held-out split was scored once. Numbers, including what retrieval adds to a first token (1 ms voice, 8 ms text), are in [`tess-memory-benchmarks.md`](tess-memory-benchmarks.md#adaptive-per-turn-selection-retrieval-only).

### Feedback and what the loop may tune

After every turn the mind records the outcome of its own injection, as ids and signal names only, with no memory or message text: `used` (the reply drew on that memory), `unused`, `missed` (a deep-recall lookup within 90 s of the injection, i.e. the injection did not answer him), and `corrected`. It lives in `mind_injection`, is deleted with the memories it names, and feeds the tuner as a Laplace-smoothed per-memory usefulness prior — a gentle nudge in ranking, never a gate.

`PolicyTuner` may now step pool size, the relevance floor, the marginal cutoff, the rerank weights and query expansion on/off, alongside the fusion and slot knobs. It never varies `voiceTotalBytes` or `textTotalBytes`. Proposals still pass the sealed gate (cheap half ranks, gate half judges, two probes better overall, neither mode worse, voice bytes no more than a fifth heavier) and are applied only on approval, with the review journal restoring the exact previous settings on rollback — including the settings an owner edit replaced.

### Dream briefing on fresh voice sessions

Krish decided that `dream_briefing` keeps its **100 B voice budget** on the first turn of a fresh voice session. It is part of Tess's continuity handoff, alongside the previous-session summary, rather than a text-only slot. The narrow exception is the proactivity-shift line. It stays text-only because Krish inspects and adjusts the meter in writing. The general dream briefing still loads on voice within the 100 B cap.

### Why 640 B voice / 2,400 B text (reconciling `ContextPolicy` and the prototype)

Previously, `ContextAssembler` capped voice at 350 B, `DEFAULT_CONTEXT_POLICY` capped voice at 520 B (with `memories.minRelevance = 0.50`), and the prototype proposed 700 B (with `memories.minRelevance = 0.55`).

- **Why not 350 B or 520 B:** `Now` (100 B) + `Tess` (90 B) + `About Krish` (120 B) + `Krish's preferences` (150 B) already sum to 460 B. At 520 B, even a single 75 B memory snippet was starved whenever a preference matched; at 350 B, `ContextAssembler` silently truncated the tail after `planContext` had already budgeted it.
- **Why 640 B voice:** Leaves 180 B of headroom for 2 short retrieved memories (75 B each) or a memory plus `Project memory` / `Krish's voice` on busy turns, while keeping the worst-case voice slice under ~160 tokens (and typical turns around 350–450 B). `TessContextService` now passes the policy's caps into `ContextAssembler` and drops the redundant 800 B legacy `privateBlock` when the mind is active.
- **100 B of that 640 B is reserved for the `scene` slot.** The reservation is real, not a wish: `planContext` holds the scene slot's bytes back from every other slot even while nothing fills it, so the other slots may spend at most 540 B on voice. A scene summary from the voice stack therefore always has room and can never push the total past 640 B. Nothing fills the slot yet; text turns carry no scene at all.
- **Why `memories.minRelevance = 0.50`:** Matches the threshold tuned on the real-thread dev split and PrefEval benchmarks ([`tess-memory-benchmarks.md`](tess-memory-benchmarks.md)).
- **Speaker privacy:** Guests (`guest:*`) never receive owner memory, owner profile, `Now`, `Previous session`, or `Dream briefing`. Unknown speakers (`unknown`) receive only `Mode:` and `Tess:` (system state).

---

## Deep recall rule and tools

Registered in [`apps/server/src/tess/TessToolRegistry.ts`](../../apps/server/src/tess/TessToolRegistry.ts) and wired in [`apps/server/src/server.ts`](../../apps/server/src/server.ts):

| Tool                     | When Tess calls it                                                                                                                                                            | Privacy boundary                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `search_memory`          | Past conversations, earlier decisions, preferences, or details missing or truncated in the injected slice (hybrid FTS + embeddings + cross-encoder rerank + graph expansion). | Scoped to `speakerSubject`; `unknown` gets empty results. |
| `lookup_timeline`        | Foreground activity history beyond the two-line `Now` header ("what was I doing at 2pm?", "where was that doc?").                                                             | Owner only.                                               |
| `lookup_knowledge_graph` | Structured facts and relationships for a person, project, tool, place, or topic; `includeHistory=true` checks how a fact changed over time.                                   | Scoped to `speakerSubject`; `unknown` gets empty results. |
| `lookup_project_memory`  | Conventions, rules, and decisions for a specific project (from its project memory store and `.tess/memory.md`).                                                               | Project facts only; never personal facts or secrets.      |

### Voice responsiveness

- **Fast path:** If the current session or injected context already answers the turn, Tess answers immediately with zero tool calls.
- **Spoken preamble:** When a voice turn requires deep recall, Tess emits one short, varied acknowledgement (2–5 words, e.g. `"Let me check."`, `"One second."`, `"Checking my notes."`) in the same step before the tool call. `TessRuntimeService` flushes that sentence to TTS before executing the tool so audio starts right away instead of dead air.
- **Text turns:** Skip spoken filler and call the tool directly.
- **Bounded search:** At most 1–2 targeted lookups per voice turn; if nothing is found, say so plainly.

---

## Learned proactivity meter

Source of truth: [`packages/tess-kernel/src/mind/ProactivityMeter.ts`](../../packages/tess-kernel/src/mind/ProactivityMeter.ts), integrated into [`DreamApplier`](../../packages/tess-kernel/src/mind/DreamV2.ts) and [`TessMindService`](../../apps/server/src/tess/mind/TessMindService.ts).

There is **no fixed daily cap** (the old 3/day cap is removed). Instead:

- **Hard rules always hold:** Never interrupt while Krish is typing, speaking, or mid-flow; speak unprompted only at natural boundaries (or when asked); attach a one-line reason and inspectable source to every note; one word cancels or snoozes.
- **Live feedback during the day:** Acting on or welcoming a proactive note nudges the meter up gently; dismissing or ignoring it nudges it down. Three consecutive dismissals (or <30% usefulness after 3+ reactions) suppress that topic for 7 days.
- **Dream consolidation:** During nightly/idle dreaming, `DreamApplier.consolidateProactivity` reviews the day's queued reactions, updates overall, per-topic, time-of-day (`morning` / `afternoon` / `evening` / `night`), and activity buckets (context buckets influence decisions once they have ≥3 samples), detects notable patterns, and records a reversible **`proactivity` review-journal entry**. Rolling back or rejecting that journal entry restores the exact pre-dream meter state.
- **Next-session briefing (text only):** When dreaming produces a notable shift (e.g. a topic raised, suppressed for 7 days, or a quieter time-of-day pattern), a single short line is included in the next fresh **text** session's `dream_briefing` (never spoken on voice).
- **Visible and adjustable (reverse state):** Krish can inspect, nudge, set, or reset the meter (overall or for a single topic, clearing any suppression) through the `proactivity_meter` tool.

---

## Scene-decision calibration

Source of truth: [`packages/tess-kernel/src/mind/SceneDecisionStats.ts`](../../packages/tess-kernel/src/mind/SceneDecisionStats.ts), with the voice-facing API in [`apps/server/src/tess/mind/http.ts`](../../apps/server/src/tess/mind/http.ts). This replaces the rejected per-sentence directedness soft-check model.

The voice stack records only the outcome envelope with `POST /api/tess/mind/scene-decisions`: `moment_id`, `scene_state` (`owner_alone`, `others_present`, or `on_call`), `decision` (`answer`, `micro_ack`, `soft_offer`, `park`, or `silent`), `reaction` (`engaged`, `ignored`, `not_now`, or `repeated`), and optional topic/app/time labels. It must never send or store raw audio, transcripts, screen text, or free-form sensitive context.

Recorded outcomes stay pending until dreaming. Dream consolidation then:

- feeds every outcome into the proactivity meter;
- records one reversible **`scene-decision` review-journal entry** whose rollback restores both the scene counts/thresholds and the paired meter state;
- calibrates per-scene `name_fusion_threshold` and `speak_threshold` within safe bounds. `repeated` means a missed call and lowers the name threshold slightly; `ignored` or `not_now` after a spoken answer/offer/ack raises the speak threshold; `engaged` reinforces speaking. `on_call` stays strict: its name threshold never falls below **0.85**.

Voice polls `GET /api/tess/mind/scene-decisions/thresholds` for calibrated thresholds in the voice-side `SceneThresholds` shape, and `GET /api/tess/mind/scene-decisions/tolerance?scene_state=...` for the proactivity-derived 0–1 tolerance. `POST /api/tess/runtime/notifications/park` implements the voice `park(text, moment_id)` protocol by enqueueing a `parked` notification with the moment id and delivery reason; normal proactivity rules still decide when it is surfaced.

Kernel erasure also forwards subject/time-range erasures to the voice side through the loopback URL configured in `T3_TESS_VOICE_ERASE_URL`. The receiver is a voice-side responsibility: it accepts `POST` JSON `{ "subject"?, "since"?, "until"? }`, with times in epoch seconds, and applies its storage-budget erase. The call is best-effort so an offline voice receiver cannot block local erasure. Without that variable Tess erases locally and does not call out.

## Background-role model routing

Source of truth: [`apps/server/src/tess/mind/TessMindModels.ts`](../../apps/server/src/tess/mind/TessMindModels.ts) and the **Tess settings → Models** panel.

Each background role (`dream`, `scout`, `researcher`, `reviewer`, `judge`) has a server-owned route: `subscription` (an explicit signed-in cloud provider and model), `local` (an exact loopback OpenAI-compatible endpoint and model), `off`, or the legacy `brain` route. `GET/POST /api/tess/mind/roles` reads and replaces the whole list with optimistic revision checks; `GET /api/tess/mind/local-models` discovers only loopback endpoint model lists for the picker.

Routing is strict. A local role never falls back to a cloud provider, and a missing or empty local model simply means the role does not run. A cloud role never falls back to a local model, and remote-disabled input does not run remotely. The server rejects duplicate/missing roles, cloud roles without an explicit provider/model, non-loopback local endpoints, and judge configurations that use the same model family as a role being graded.

Because this choice is part of Tess rather than a machine capability, it is stored under the server mind key `mind.roles` so it can follow her between machines. When merging with the `tess/entity` settings-scope registry, add `mind.roles` as a server `follows_tess` entry; local endpoints and installed model files themselves remain per-machine.

---

## Cited sources

- **Anthropic — Effective Context Engineering for AI Agents** (engineering blog): context as a finite attention budget; "context rot" as prompts grow; smallest set of high-signal tokens; structured sections; tool minimization and just-in-time retrieval.
- **Anthropic — Prompt Caching & Tool Use Best Practices** (Claude Docs): strict prefix stability (`Tools -> System Prompt -> Messages`), keeping dynamic per-turn state after the cached static prefix.
- **OpenAI — Realtime Prompting Guide** (OpenAI Platform Docs): short imperative bullets over dense paragraphs, zero conflicting rules, varied sample phrases, and brief spoken preambles to avoid dead air before tool calls on voice.
- **OpenAI — Memory in ChatGPT & Codex Local Memories** (Help & Docs): editable memory, distinction between "don't mention" and deletion, idle-time consolidation, and timeline-as-tool rather than raw screen dumps.
- **Anthropic — Claude Memory & Projects** (Help & Blog): project-scoped memory boundaries, never-save / opt-in sensitive categories, and the rule that background memory review merges and archives without inventing new facts.
- **MemGPT / Letta** (arXiv:2310.08560; Letta Docs; Sleep-time Compute, arXiv:2504.13171): two-tier context hierarchy (small always-loaded core vs unbounded on-demand archival store), auditable diffs, and offline sleep-time consolidation.
- **Mem0** (arXiv:2504.19413): compact retrieved memory slices yielding >90% token savings and ~91% lower p95 latency compared to full-history context.
- **Zep / Graphiti** (arXiv:2501.13956): bi-temporal knowledge graph (`valid_from` / `valid_to` / invalidation) so superseded facts become queryable history rather than contradicting current memory.
- **Chroma Research — Context Rot** & **Liu et al. — Lost in the Middle** (arXiv:2307.03172): empirical degradation of recall as context length grows, motivating tight per-turn voice budgets.
