// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- synchronous local eval code runs outside Effect.
// Checks the TS WordPiece + ONNX embedder against Hugging Face `tokenizers` + Python onnxruntime.
// Usage: node evals/tess-mind/embedder-parity.ts <modelDir> <pythonReferenceScript>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import { loadWordPieceVocab, wordPieceIds } from "../../packages/tess-kernel/src/index.ts";

const [
  modelDir = "/Volumes/DellSSD/tess-models/bge-small-en-v1.5",
  refScript = NodePath.join(import.meta.dirname, "embedder_reference.py"),
] = process.argv.slice(2);
if (!refScript) throw new Error("Pass the python reference script path.");

const texts = [
  "Hello, world!",
  'Krish\'s T3-Code fork (tess/personality-rsi) uses Effect.fn("x") — naïve café résumé.',
  "What did I decide about the 6-hour rollup on 2026-12-03 at 9:41pm?",
  "unbelievably-long-hyphenated_identifier_with_underscores and URLs https://example.com/a?b=c",
  "中文测试 mixed with English and emoji 🎉 tabs\tand\nnewlines",
  "Don't mirror his mood; she's amused when absurd things work!!!",
  "SenseVoice + Kokoro = voice; LongMemEval/LoCoMo are benchmarks.",
  "   leading and trailing spaces   ",
];
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-parity-"));
const input = NodePath.join(dir, "in.json");
const output = NodePath.join(dir, "out.json");
NodeFS.writeFileSync(input, JSON.stringify(texts));
NodeChildProcess.execFileSync("python3", [refScript, input, output], { stdio: "inherit" });
const reference = JSON.parse(NodeFS.readFileSync(output, "utf8")) as {
  ids: number[][];
  embs: number[][];
};
const vocab = loadWordPieceVocab(
  NodeFS.readFileSync(NodePath.join(modelDir, "tokenizer.json"), "utf8"),
);
let tokenMismatches = 0;
texts.forEach((text, i) => {
  const ours = wordPieceIds(text, vocab, 256);
  if (JSON.stringify(ours) !== JSON.stringify(reference.ids[i])) {
    tokenMismatches++;
    console.log("TOKEN MISMATCH", JSON.stringify(text), ours, reference.ids[i]);
  }
});
const embedder = await TessEmbedder.load(modelDir);
const ours = await embedder.embed(texts);
const cosines = ours.map((vector, i) =>
  vector.reduce((sum, v, j) => sum + v * reference.embs[i]![j]!, 0),
);
const minCos = Math.min(...cosines);
const [a, b, c] = await embedder.embed([
  "my favourite editor is neovim",
  "I prefer to code in vim",
  "the offsite moved to Lisbon",
]);
const dot = (x: Float32Array, y: Float32Array) => x.reduce((s, v, i) => s + v * y[i]!, 0);
const result = {
  texts: texts.length,
  tokenMismatches,
  minCosineVsReference: Number(minCos.toFixed(6)),
  similarPair: Number(dot(a!, b!).toFixed(4)),
  unrelatedPair: Number(dot(a!, c!).toFixed(4)),
  modelBytes: embedder.info.modelBytes,
};
console.log(JSON.stringify(result, null, 2));
NodeFS.rmSync(dir, { recursive: true, force: true });
if (tokenMismatches > 0 || minCos < 0.995 || result.similarPair <= result.unrelatedPair)
  process.exit(1);
