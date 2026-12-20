# Tess on local models

What we learned running Tess's mind on small local models, measured on Krish's Mac (Apple M4, 16 GB) in December 2026. Today, local is the "cheap mode": the last-resort fallback for every mind role. The working roles default to GPT-6.1 Terra and the judge to Muse Ember; Devin's SWE-2.1 stays available as an explicit pick.

## Setup

Weights, datasets, the eval cache and results all live on the external `DellSSD` drive. Nothing local runs while it is unplugged.

| Role in evals     | Model                                   | Path                                                       | Port       |
| ----------------- | --------------------------------------- | ---------------------------------------------------------- | ---------- |
| Answerer, dreamer | Qwen3-4B-Instruct-2507, MLX 4-bit       | `/Volumes/DellSSD/tess-models/Qwen3-4B-Instruct-2507-4bit` | 18431      |
| Judge             | Llama-3.2-3B-Instruct, MLX 4-bit        | `/Volumes/DellSSD/tess-models/Llama-3.2-3B-Instruct-4bit`  | 18432      |
| Embedder          | bge-small-en-v1.5 int8, 384 dims, 34 MB | `/Volumes/DellSSD/tess-models/bge-small-en-v1.5`           | in process |
| Reranker          | ms-marco-MiniLM-L-6-v2 int8, 22 MB      | `/Volumes/DellSSD/tess-models/ms-marco-MiniLM-L-6-v2`      | in process |

```sh
python3 -m mlx_lm.server --model /Volumes/DellSSD/tess-models/Qwen3-4B-Instruct-2507-4bit \
  --host 127.0.0.1 --port 18431 --prompt-cache-size 3 --prompt-cache-bytes 1200000000
python3 -m mlx_lm.server --model /Volumes/DellSSD/tess-models/Llama-3.2-3B-Instruct-4bit \
  --host 127.0.0.1 --port 18432 --prompt-cache-size 2 --prompt-cache-bytes 300000000
```

The reranker is optional in production. `TessMindService` loads it from `T3_TESS_RERANKER_DIR` or `<stateDir>/tess/models/ms-marco-MiniLM-L-6-v2`, and uses it only on text turns. Voice turns skip it to stay fast. Results are in [tess-memory-benchmarks.md](tess-memory-benchmarks.md).

- Start each server from your own shell and keep its PID. Stop it by that PID only.
- Running both servers alongside an eval got the Qwen server killed once (exit 137). With 16 GB, keep the prompt-cache byte caps and run only one heavy eval at a time.

### How roles are wired

[`TessMindModels.ts`](../../apps/server/src/tess/mind/TessMindModels.ts) gives each role (dream, scout, researcher, reviewer, judge) a backend: `subscription`, `brain`, `local` or `off`.

- **Order.** A role tries its subscription model first, then the brain, then the local OpenAI-compatible URL.
- **Private data.** If the input must stay on the Mac (remote dreaming switched off), the role goes straight to local.
- **Defaults.**
  - The working roles use Terra through the `codex` instance; the judge uses Muse Ember through the `muse` instance.
  - Devin's `swe-2-1-medium` through `devin` stays available as an explicit judge pick.
  - The local fallback is `127.0.0.1:18431`, and `:18432` for the judge.
- **Judge family.** `judgeFamilyConflict` refuses role settings where the judge uses the same instance and model as any other role. It compares exact models, not families, so keeping the family different is still up to whoever picks the models. An untouched built-in judge is exempt; a judge saved explicitly must differ from the roles it grades.

**Known gap.** The server registers no subscription transport. `layerFromProviderInstanceRegistry` has no CLI transport yet, so every subscription role falls back to local on the server today. The evals call the CLIs directly through [`evals/tess-mind/lib/frontier.ts`](../../evals/tess-mind/lib/frontier.ts).

## Measurements

Measured with `mlx_lm.generate --verbose` on a ~3.3k-token prompt and 400 output tokens, with a LongMemEval run going alongside:

| Model                  | Prefill   | Decode     | Peak memory |
| ---------------------- | --------- | ---------- | ----------- |
| Qwen3-4B-Instruct-2507 | 229 tok/s | 20.8 tok/s | 3.4 GB      |
| Llama-3.2-3B-Instruct  | 341 tok/s | 29.4 tok/s | 2.8 GB      |

Both together need about 6.2 GB before prompt caches. That is why running both servers beside an eval on 16 GB got one killed. The rates below come from the usage logs of recorded runs. They include prefill.

**Cheap mode (Qwen):**

- A dream call takes 38–47 s for 0.8–1.4k output tokens, about 22–30 tok/s end to end.
- A LongMemEval question takes 35–55 s with the embedder (embedding is about 6.3 s of that), and the read prompts average about 2.7k tokens.
- Each item costs nothing beyond electricity.

**Frontier, measured on the Codex 5-hour window (Terra, before batching):**

- About 0.26% of the window per call: 54 persona calls plus 1 probe moved it from 1% to 15%.
- Every call carries about 17k tokens of Codex overhead.
- A LoCoMo item costs 3 answer calls (61k prompt tokens), plus 2.3 judge calls.
- So the frontier tier now answers with SWE-2.1 (Devin, free but rate-limited to about 20 calls per 8 minutes) and grades with Terra in batches of up to 10 items per call. On 30 LoCoMo items, batched Terra matched single-item Terra 30/30 and Neon matched Terra 30/30. Batching only fills when many answers finish together: LoCoMo got about 10× fewer judge calls, LongMemEval and PrefEval about 1.5×. All three benchmarks together used about 45% of a Codex window. `TESS_EVAL_JUDGE=neon|haiku|terra` switches the judge in either tier.

### Cheap mode next to frontier

Each row compares two runs with the same subset and prompts, unless the "Notes" column says otherwise.

| Check                                                                          | Cheap (Qwen answers)                                                   | Frontier (SWE-2.1 answers)                                                 | Notes                                                                                              |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| LongMemEval_S, QA accuracy (hybrid / fts / oracle)                             | .783 / .717 / .767 (60 q, Llama judge)                                 | .819 / .764 / .847 (72 q, Terra judge)                                     | not the same judge or subset. Frontier is weakest on single-session-preference (.5 hybrid)         |
| LoCoMo, Mem0 judge prompt, Terra grading both, J (hybrid / fts / oracle)       | .517 / .45 / .683                                                      | .583 / .517 / .833                                                         | 60 q, same subset and judge. The Llama judge scored the same Qwen answers .733: it is lenient      |
| PrefEval explicit, 40 items, accuracy (zero-shot / RAG / Tess memory only)     | 18 of 40 answered; one Qwen call runs past the 5-minute timeout        | .975 / .975 / .25                                                          | Tess recalled the stated preference for only 17.5% of items: memory ingest misses most preferences |
| Sealed real threads, same-thread hit rate (keyword / mind hybrid voice / chat) | .472 / .583 / .611                                                     | no model                                                                   | local only; mean context 799 → 200 bytes in voice                                                  |
| Dream: alias resolved / current fact / stale fact still live                   | .5 / .5 / 0                                                            | 1 / 1 / 0 (Terra)                                                          | 12 synthetic episodes                                                                              |
| Persona: mirrors his mood / fits her state                                     | before 0 / .11, slot .03 / .19, cue as data 0 / .33 (36 pairs per arm) | before .17 / .61, slot 0 / .72, cue as data 0 / .89 (Terra, 18-pair pilot) | different subsets. Both agree that passing his tone as data, not as an instruction, works best     |
| Mind-knob self-improvement                                                     | no model                                                               | no model                                                                   | deterministic; kept "sharper fusion" (rrfK 15→8), gate +4.4 probes                                 |

## Lessons

**What worked with 4B models**

- **One JSON object per call.** It must hold a fixed op list (`{"ops":[...]}`) and cite labels like `m3` rather than raw ids. [`parseDreamV2`](../../packages/tess-kernel/src/mind/DreamV2.ts) takes the outermost object, rejects any op that cites an unseen label, and caps the op count. The validator, not the model, keeps the memory store safe. No dream from either model had an op rejected.
- **Deterministic fallbacks everywhere.** When the JSON doesn't parse, the merge falls back to its defaults. Retrieval, context assembly and the mind-knob self-improvement use no model at all, so they work the same in cheap mode.
- **Small, budgeted inputs.** A dream reads only the newest 60 memories in time order, with a 1,500-token cap on output. Retrieval returns the top 10 under a byte budget, and the voice context stays near 200 bytes.
- **Grading.** A string match in front of the judge decides the easy cases without a model call.

**Where they failed**

- **Dreaming.**
  - Before the round-2 fix, Qwen left a stale fact live in half of the cases and resolved only half the aliases.
  - After the fix, stale facts get closed, but alias resolution and current facts stay at .5. Terra reaches 1 on both.
- **Skill extraction.**
  - Before the fix, Qwen's one run produced a single candidate skill with 1 success. After it, the same run produced an active skill with 3 successes.
  - Terra kept a failed attempt as its own candidate skill, which is the behaviour the design wants.
- **Judging.**
  - The strict rubric marked partial and abstaining answers wrong, which hit Terra's cautious answers hardest. The two judges never graded the same answers, so we can't say how far they agree.
  - Use one judge prompt across tiers. LoCoMo now uses Mem0's prompt in both.
- **Persona.** Qwen rarely names her own state (.33 at best) even when it stops mirroring. Terra does it 89% of the time with the same prompt.
- **The judge's family must differ from the answerer's.** A model that grades its own family's answers inflates the score. `judgeFamilyConflict` enforces this for the mind roles. The evals pair Qwen with Llama, and Terra with SWE-2.1 (or Gemini Neon or Haiku when SWE is rate-limited). Tess's built-in judge used SWE-2.1 until Devin's paid plans lapsed, then Terra; it now defaults to Muse Ember.

## Going fully local

1. **First:** retrieval, context policy and mind-knob self-improvement are already local and deterministic. Scout and researcher can go next on a 4B model, because they produce short lists that are checked downstream.
2. **Needs a bigger local model:**
   - **Dreaming:** alias resolution and current-vs-stale facts.
   - **The reviewer.**
   - **The judge,** which has to be a different family again.
   - **Persona direction.**
3. **What to try next:**
   - **A 14B–32B quantized model for the dreamer and reviewer.** An M4 with 16 GB fits a 14B model at 4 bits with little room to spare; 32B needs a bigger Mac or the Dell.
   - **Distilling.** Fine-tune Qwen on Terra's dream and persona outputs from synthetic and public data. Never use real-thread data: it may only go to loopback models.
   - **LoRA fine-tunes per role,** gated by the same sealed before/after evals.

## Rerunning

```sh
# cheap mode (needs the MLX servers above)
TESS_EVAL_TIER=cheap node evals/tess-mind/locomo.ts
# frontier: Terra answers, SWE-2.1 judges; TESS_EVAL_JUDGE=neon or haiku swaps the judge
node evals/tess-mind/locomo.ts --per-category 5
node evals/tess-mind/longmemeval.ts --per-type 3
node evals/tess-mind/dream-before-after.ts
node evals/tess-mind/persona-mirroring.ts --moods 3
```
