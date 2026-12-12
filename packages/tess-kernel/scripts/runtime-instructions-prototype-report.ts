/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import -- prototype report generator writes the requested research artifact.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { getEncoding } from "js-tiktoken";
import {
  assembleRuntimeProbe,
  countJarvisPasses,
  createRuntimeProbeState,
  evaluateJarvisPrototype,
  LEGACY_TESS_INSTRUCTIONS,
  RUNTIME_PROBE_TURNS,
  stateForProbeTurn,
  TESS_RUNTIME_INJECTION_TABLE,
  TESS_RUNTIME_INSTRUCTIONS,
} from "../src/context/RuntimeInstructions.prototype.ts";

const outPath = process.argv[2];
if (!outPath) throw new Error("usage: node runtime-instructions-prototype-report.ts <output.md>");

const encoding = getEncoding("cl100k_base");
const tokens = (text: string) => encoding.encode(text).length;
const base = createRuntimeProbeState();

const rows = RUNTIME_PROBE_TURNS.map((turn) => {
  const state = stateForProbeTurn(base, turn);
  const before = assembleRuntimeProbe({ state, turn, variant: "legacy" });
  const after = assembleRuntimeProbe({ state, turn, variant: "prototype" });
  return {
    turn,
    before,
    after,
    beforeTokens: tokens(before.text),
    afterTokens: tokens(after.text),
    totalBefore: tokens(LEGACY_TESS_INSTRUCTIONS) + tokens(before.text) + tokens(turn.input),
    totalAfter: tokens(TESS_RUNTIME_INSTRUCTIONS) + tokens(after.text) + tokens(turn.input),
  };
});

const average = (values: ReadonlyArray<number>) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;
const jarvis = evaluateJarvisPrototype(base);
const passes = countJarvisPasses(jarvis);
const contextBefore = average(rows.map((row) => row.beforeTokens));
const contextAfter = average(rows.map((row) => row.afterTokens));
const totalBefore = average(rows.map((row) => row.totalBefore));
const totalAfter = average(rows.map((row) => row.totalAfter));
const reduction = (1 - contextAfter / contextBefore) * 100;

const yesNo = (value: boolean) => (value ? "pass" : "fail");
const fence = (text: string) => `\`\`\`text\n${text.length > 0 ? text : "(empty)"}\n\`\`\``;

const injectionRows = TESS_RUNTIME_INJECTION_TABLE.map(
  (row) =>
    `| ${row.slot} | ${row.trigger} | ${row.loads} | ${row.voiceBytes} | ${row.textBytes} | ${row.relevanceThreshold} | ${row.deduplicated} | ${row.stale} |`,
).join("\n");

const turnRows = rows
  .map(
    (row) =>
      `| ${row.turn.id} | ${row.turn.label} | ${row.turn.mode}/${row.turn.speaker} | ${row.beforeTokens} | ${row.afterTokens} | ${row.totalBefore} | ${row.totalAfter} | ${row.after.includedIds.join(", ") || "none"} |`,
  )
  .join("\n");

const jarvisRows = jarvis
  .map(
    (row) =>
      `| ${row.id} | ${row.name} | ${yesNo(row.legacyPass)} | ${yesNo(row.prototypePass)} | ${row.method} | ${row.note} |`,
  )
  .join("\n");

const examples = rows
  .map(
    (row) => `<details>
<summary>${row.turn.id}: ${row.turn.label} (${row.turn.mode}, ${row.turn.speaker})</summary>

Input: ${row.turn.input}

Before context: ${row.beforeTokens} tokens, ${row.before.bytes} bytes:

${fence(row.before.text)}

After context: ${row.afterTokens} tokens, ${row.after.bytes} bytes:

${fence(row.after.text)}

</details>`,
  )
  .join("\n\n");

const markdown = `# Tess runtime instructions prototype: 2026-12-04

This is a prototype for GitHub issue Flame119052/t3code#26. It is meant for Krish to react to. It is not the final build.

## The short version

The prototype makes Tess's instructions explicit, shrinks the per-turn memory dump, and treats history as something Tess looks up instead of something always pasted into the prompt.

The main choice is about the activity timeline. The research said: never auto-inject the activity timeline. I kept a very small **Now** header and removed the full timeline. The header says only the current app, project or activity, how long it has been happening, and the last one or two completed actions. It answers "what am I doing?" without leaking a long timeline into every turn. Anything older or deeper is available through a timeline lookup tool. That keeps the useful part of the existing Now block while following the research rule.

## Full runtime instructions

${fence(TESS_RUNTIME_INSTRUCTIONS)}

Runtime code appends one line with the tools available in the current turn. The fixed prompt is ${tokens(TESS_RUNTIME_INSTRUCTIONS)} cl100k tokens in this measurement; the old fixed prompt approximation is ${tokens(LEGACY_TESS_INSTRUCTIONS)} tokens.

## Injection table

Bytes are maximum bytes of injected context, not counting the fixed system prompt. "On demand" means a tool lookup rather than automatic injection.

| Slot | Trigger | Loads | Voice bytes | Text bytes | Relevance threshold | Deduplicated by | Goes stale by |
| --- | --- | --- | ---: | ---: | --- | --- | --- |
${injectionRows}

## How the prototype is wired

The prototype reuses \`ContextAssembler\`; it does not fork the renderer. The only assembler change is a test/prototype hook that lets the caller override the private block and byte caps. The before side uses the existing caps and the existing private profile block. The after side removes the private block, uses the prototype slot policy, and passes the same planned sources through the same assembler.

The full runtime instructions are also wired into \`buildTessSystemPrompt\` on this branch, so the server prompt path uses the new text. The memory policy, project-memory reader, and live notification injection are still prototype harness behavior, not finished production plumbing.

## Measurement method

- Twenty realistic turns: voice and text, guest and unknown speakers, project questions, history questions, a proactive boundary, don't-mention versus forget, sensitive memory, and hostile text inside tool output.
- Token counts use cl100k_base as a shared approximation. A provider's exact tokenizer can differ a little.
- "Context tokens" means the assembled per-turn context only.
- "Total prompt estimate" adds the fixed instructions, assembled context, and the user's input. It does not count tool definitions or provider overhead. If a provider caches the fixed instructions, the context-token column is closer to the real marginal cost.
- No real model calls were made. The behavior tests are deterministic context/policy tests. The latency test still needs a live voice run.

## Results

- Context tokens per turn: **before ${contextBefore.toFixed(1)}, after ${contextAfter.toFixed(1)}** (**${reduction.toFixed(1)}% lower**).
- Total prompt estimate per turn without caching: **before ${totalBefore.toFixed(1)}, after ${totalAfter.toFixed(1)}**. The increase is the longer explicit instruction prompt, not the memory injection.
- Jarvis tests: **before ${passes.legacy}/${passes.total}, after ${passes.prototype}/${passes.total}**. The remaining failure is time-to-first-audio, which this harness cannot measure.

## Per-turn token counts

| Turn | Scene | Mode/speaker | Context before | Context after | Total before | Total after | Included after |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
${turnRows}

## Jarvis tests

| # | Test | Before | After | Method | Note |
| ---: | --- | --- | --- | --- | --- |
${jarvisRows}

## What changed in the examples

- Owner memory disappears from guest and unknown-speaker turns.
- Project memory follows the active project instead of leaking across projects.
- Notifications appear at a quiet boundary or when asked, with a reason and source.
- Suppressed facts are marked for silent use; forgotten facts and derived rows disappear.
- The Now block is small. The full activity timeline is not pasted into the prompt.

## Assembled context for every turn

${examples}

## Decisions Krish needs to make

1. **Fixed prompt cost.** Recommended: keep the explicit prompt only if provider prompt caching is reliable; otherwise compress it hard. The prototype prompt is much clearer, but without caching it costs about ${tokens(TESS_RUNTIME_INSTRUCTIONS)} tokens before context on every turn.
2. **How much personalization voice should carry.** Recommended: keep voice near 500 to 700 bytes and let text carry detail. The prototype usually lands under 120 context tokens for voice, but including Tess's state, Krish's voice cue, profile, Now, and memory can still crowd a short turn.
3. **Whether silent-use memory is acceptable.** Recommended: yes, but only with a visible suppression marker in internal context and a hard rule never to speak it. The alternative is safer privacy but less useful personalization.

## Limits

- This is not a live Tess run. It proves what enters the model context and how the policy behaves; it does not prove what a model will say.
- The project-memory reader and notification wiring are represented in the harness, not finished production plumbing.
- Time to first audio is not measured. That needs the real voice pipeline.
`;
NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
NodeFS.writeFileSync(outPath, markdown);
process.stdout.write(`${outPath}\n`);
