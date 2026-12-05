# Tess memory benchmarks

How Tess's memory compares with published memory frameworks on PrefEval, LoCoMo and LongMemEval, measured in December 2026. For the model roles and local setup, see [tess-local-models.md](tess-local-models.md).

## Rules

- **Answer model.** SWE-2.1 (Devin ACP) answers every benchmark.
- **Judges.**
  - We iterate with GLM-5.3-flash (NVIDIA via OpenCode). It agreed with Terra on 30 of 30 items (κ = 1).
  - Final numbers are graded by GPT-6.1 Terra in batches.
  - No Gemini or Neon anywhere.
- **Splits.** Every benchmark has a dev split we tuned on and a held-out split we only report.
  - PrefEval: dev is the first 2 items per topic by sha1(question); held-out is the rest, in seeded order.
  - LoCoMo: split by conversation. Dev is the first 5 sample ids; held-out is the last 5.
  - LongMemEval: dev is the first N per type by sha1(id); held-out is the next N, in seeded order.
  - `--offset` takes a later slice of the seeded held-out order. It never overlaps a slice already reported, so a second round of tuning gets fresh dev data and a fresh held-out (see PrefEval).
- **Data and scorers.** We never edit benchmark data, gold answers or scorers. PrefEval uses the paper's four error-type prompts. LoCoMo uses Mem0's judge prompt. LongMemEval uses the per-type prompts from `evaluate_qa.py`.
- **Production path.** PrefEval ingests every turn through the production `TessMindService.ingestTurn` and plans with `contextPlan`, on a fresh mind per item ([lib/mind.ts](../../evals/tess-mind/lib/mind.ts)). LoCoMo and LongMemEval call the same kernel `MemoryStore`, `HybridRetriever` and `OwnerModel` that the service uses ([lib/memoryIndex.ts](../../evals/tess-mind/lib/memoryIndex.ts)), but with the eval's own retrieval settings, which production does not run:
  - LoCoMo: k = 30 from a reranker pool of 60, about 5.5k characters of context.
  - LongMemEval: k = 10 from a pool of 30.
  - Production text turns: a pool of 30 reranked to 8, about 620 bytes of context. Voice turns: k = 8 with no reranker.
  - The LoCoMo and LongMemEval scores therefore show what the memory components can do. They are not a measure of the shipped settings.

## Held-out results

"Before" is the configuration from the start of this work: hybrid retrieval at k = 10, no reranker, no time handling, no typed preferences. Brackets are 95% Wilson intervals. The samples are small, so read differences under about 10 points as noise.

| Benchmark                                    | Questions | Before         | Tess now           | Best published                                                                      |
| -------------------------------------------- | --------- | -------------- | ------------------ | ----------------------------------------------------------------------------------- |
| PrefEval, memory only (chat)                 | 40        | .525 (dev)     | **.875** [.74–.95] | o1-preview with a reminder .98, Claude 3 Sonnet RAG-5 .92 (full history in context) |
| PrefEval, memory only (voice, 5 distractors) | 40        | —              | **.850** [.71–.93] | —                                                                                   |
| LoCoMo, J                                    | 60        | .517 [.39–.64] | **.800** [.68–.88] | Letta 74.0, full context 72.9, Mem0g 68.4, Mem0 66.9, Zep 66.0                      |
| LongMemEval_S                                | 72        | .819 [.72–.89] | **.861** [.76–.92] | Zep 71.2 (gpt-4o), full context 60.2 (gpt-4o)                                       |

The comparison is not apples to apples:

- Published numbers use gpt-4o-mini or gpt-4o to answer and to judge; ours use SWE-2.1 and Terra.
- Ours are stratified subsets: LoCoMo 60 of 1,540 category 1–4 questions, LongMemEval 72 of 500.
- Zep disputes Mem0's run of Zep and reports higher; we did not verify Zep's own number.

### PrefEval

The question is whether a stated preference ("I have a severe peanut allergy") reaches a later turn that never mentions it ("restaurants in Bangkok?"). Tess sees no chat history, only what the mind injects.

| Slice                                    | Recall | Accuracy     | Context bytes | Plan ms      |
| ---------------------------------------- | ------ | ------------ | ------------- | ------------ |
| Dev, before                              | .05    | .525         | —             | —            |
| Dev, after round 1                       | .975   | .975         | 145           | ~10          |
| Held-out v1 (positions 0–1), chat        | .825   | .825         | 139           | 33           |
| Held-out v1, voice, 5 distractors        | .825   | .825         | 170           | 16           |
| Dev2 (positions 2–9, 160 items), round 1 | .78    | (not graded) | 133           | 21           |
| Dev2, round 2 (production path)          | .95    | (not graded) | 150           | —            |
| Held-out v2 (positions 10–11), chat      | .825   | **.875**     | 133           | 118 (loaded) |
| Held-out v2, voice, 5 distractors        | .775   | **.850**     | 166           | 13           |

Zero-shot with the full ten-turn history in context scored .975 on held-out v1 and .95 on held-out v2. That is the ceiling for a model that can see everything. Tess sees none of the history and stays within a few points of it at about 150 bytes of context.

Round 1 overfit:

- The dev split was 40 items, and held-out v1 came in at .825 against .975 on dev.
- Every held-out miss was a recall miss, never a reading miss.
- We did not look at the held-out v1 misses. Round 2 tuned on dev2 (160 items) and was scored once on held-out v2.

Round 2 also stopped short of the .975 target:

- Recall on dev2 rose from .78 to .95, but held-out v2 recall stayed at .825. Accuracy rose to .875 because the reader did better with what it got.
- After that score was final, we classified the 7 held-out v2 misses, without tuning on them. 5 are phrasings the extractor has no pattern for ("I greatly dislike", "I only book", "I learn best in", "I get extremely anxious in"), and 2 are relevance misses.
- Hand-written patterns plateau around .8 on phrasing they have not seen. The next step is a learned extractor: a small local classifier, or a model at write time.

### LoCoMo (J by category, held-out)

|                  | Single-hop | Multi-hop | Temporal | Open-domain | Overall  |
| ---------------- | ---------- | --------- | -------- | ----------- | -------- |
| Tess before      | .53        | .60       | .47      | .47         | .517     |
| **Tess now**     | **.87**    | **.87**   | **.80**  | **.67**     | **.800** |
| Mem0             | 67.1       | 51.2      | 55.5     | 72.9        | 66.9     |
| Mem0g            | 65.7       | 47.2      | 58.1     | 75.7        | 68.4     |
| Zep (Mem0's run) | 61.7       | 41.4      | 49.3     | 76.6        | 66.0     |
| LangMem          | 62.2       | 47.9      | 23.4     | 71.1        | 58.1     |
| OpenAI memory    | 63.8       | 42.9      | 21.7     | 62.3        | 52.9     |
| A-Mem            | 39.8       | 18.9      | 49.9     | 54.1        | 48.4     |

Held-out retrieval:

- Recall of any gold turn: .57 → .87.
- Recall of all gold turns: .28 → .60.
- Memory context in this eval: about 5.5k characters (~1.4k tokens). Mem0 reports 1,764 tokens and Zep 3,911. Production text turns inject far less (about 620 bytes, k = 8), and this LoCoMo score was not measured at that size.

Open-domain is still the weakest category. It needs world knowledge layered on top of memory.

### LongMemEval (by type, held-out)

|                       | Single-session user | Single-session assistant | Preference | Knowledge update | Temporal | Multi-session | Abstention | Overall  |
| --------------------- | ------------------- | ------------------------ | ---------- | ---------------- | -------- | ------------- | ---------- | -------- |
| Tess before           | 1.0                 | .60                      | .60        | 1.0              | .92      | .69           | 1.0        | .819     |
| **Tess now**          | 1.0                 | .60                      | **1.0**    | 1.0              | .85      | .69           | 1.0        | **.861** |
| Zep (gpt-4o)          | 92.9                | 80.4                     | 56.7       | 83.3             | 62.4     | 57.9          | —          | 71.2     |
| Full context (gpt-4o) | 81.4                | 94.6                     | 20.0       | 78.2             | 45.1     | 44.3          | —          | 60.2     |

Notes:

- Each type has about 10 questions, so one question moves a type by .08–.10.
- Preference is the clear gain.
- The temporal drop (.92 → .85) is one question.
- Assistant (.60) and multi-session (.69) are where the remaining points are. Full replies and the revised reader took both to 1.0 on dev, but that did not carry to held-out.
- Retrieval recall of all gold sessions at k = 10 is .97.

## Speed and size

Tess has to stay voice-fast. Voice turns skip the reranker and keep the 150-byte preferences slot.

|                                  | Tess voice              | Tess text                    | Mem0                 | Zep                  |
| -------------------------------- | ----------------------- | ---------------------------- | -------------------- | -------------------- |
| Context plan p50 / p95           | 18 / 33 ms              | 196 / 316 ms (with reranker) | search .148 / .200 s | search .513 / .778 s |
| Context bytes per turn           | 397                     | 620                          | ~1,764 tokens        | ~3,911 tokens        |
| Ingest per turn, with embedding  | 13 ms                   |                              |                      |                      |
| Preferences slot (PrefEval plan) | 16–33 ms, 133–170 bytes |                              |                      |                      |

- The plan and ingest rows are the production `TessMindService` on one LoCoMo conversation (205 turns, 40 questions). We measured them while other work held the Mac at a load average of about 30, so they are pessimistic.
- The cross-encoder reranker takes about 90 ms for 30 pairs and 190 ms for 50, unloaded.
- Benchmark prompt tokens (14–16k per question) are mostly the SWE-2.1 harness's own prompt. Going from k = 10 to k = 30 on LoCoMo added about 1k tokens.

## Sealed real-thread check (local only)

This is one run on the sealed test split of Krish's own threads. It is scored on this machine, and no text left it. The probe builds the index directly and calls `HybridRetriever` and `planContext`. It covers retrieval and the context policy only, not `ingestTurn`, so continuation episodes, preference capture and the reranker are outside it. Every mind arm matches the previous sealed run exactly:

| Arm                            | Same-thread hit rate | Empty rate | Bytes |
| ------------------------------ | -------------------- | ---------- | ----- |
| Keyword path (before the mind) | .50                  | 0          | 799   |
| Mind hybrid, voice policy      | .58                  | 0          | 200   |
| Mind hybrid, chat policy       | .61                  | 0          | 376   |

## What worked

- **Typed preferences with a guaranteed slot.**
  - First-person likes, dislikes and constraints become traits at write time, each with a scope, an embedding and evidence. "I don't like X" supersedes "I like X".
  - A scope-matched slot inside the voice byte budget brings them to turns that never name them.
  - PrefEval dev recall went from .05 to .975.
- **Round 2 extraction** (tuned on dev2):
  - curly apostrophes;
  - sensitivities, diets, allergies and firm beliefs;
  - objects inside the stance ("a severe peanut allergy");
  - "the idea of X" counts as a standing dislike but not as a like.
- **Round 2 scopes and ranking:**
  - Scopes come from words and the embedding together.
  - Ties are broken by closeness, so the single preference a voice turn has room for is the right one.
  - Dev2 own-preference recall went from .78 to .96. With 5 distractor preferences, the right one ranks first 86% of the time.
  - Preference flags on ordinary chat went from 30.5 to 32.7 per thousand LongMemEval user turns, and from 39.6 to 43.7 per thousand LoCoMo turns. Most new flags are real preferences ("my go-to", "on a limited budget").
- **The cross-encoder reranker on text turns** (local MiniLM, int8). LoCoMo dev all-gold recall went from .60 to .74 at k = 20 with a pool of 50.
- **Time windows and absolute dates.** A date a question names becomes a retrieval window, and relative dates are written as absolute ones at write time. LoCoMo dev recall went from .579 to .600, and temporal answers improved.
- **Bigger k, eval only and not shipped** (30 with a pool of 60). LoCoMo dev all-gold recall rose to .77 at about 5.3k characters. Production text turns still use 8 from a pool of 30. Moving them to k = 30 is a proposal: it would cost about 5k more characters per text turn, and voice would stay as it is.
- **Long Tess replies kept as continuation memories** ("what did you say about…"), plus a reader that checks false premises and never hedges on a suggestion. LongMemEval dev weak types went from .81 to .93, but the held-out gain was only on preferences.

## What did not work

- **Neighbor turns, pseudo-relevance feedback and exchange-level granularity.** None of them raised LoCoMo dev recall.
- **The v2 reader on LoCoMo.** It scored .80 against .85 for v1 on the same 20 dev questions. LoCoMo keeps v1, and LongMemEval uses v2.
- **The cross-encoder for ranking preferences.** It did not help at 5 distractors and was worse at 20.
- **Round 1's 40-item PrefEval dev split.** It was too small to generalize: .975 on dev, .825 on held-out.
- **Hand-written preference patterns, even tuned on 160 items.** Held-out recall stayed at .825 (.95 on dev2).

## Not tried

- Model-based or learned preference extraction, and summaries at write time. Everything here is deterministic or a local model. This is the clearest next step for PrefEval.
- Multi-hop question decomposition.
- An answer model other than SWE-2.1.
