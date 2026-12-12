// oxlint-disable effecttsgo/node-builtin-import -- onnxruntime and the tokenizer load from local files synchronously; this is a plain adapter, not Effect code.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { loadWordPieceVocab, wordPieceIds, type WordPieceVocab } from "@t3tools/tess-kernel";

type Ort = typeof import("onnxruntime-node");
type Session = Awaited<ReturnType<Ort["InferenceSession"]["create"]>>;
const requireOrt = NodeModule.createRequire(import.meta.url);

/**
 * Local cross-encoder (ms-marco-MiniLM-L-6-v2, int8 ONNX): reads the query and a memory together
 * and scores how well the memory answers it. Runs fully on this machine.
 */
export class TessReranker {
  readonly #session: Session;
  readonly #ort: Ort;
  readonly #vocab: WordPieceVocab;

  private constructor(ort: Ort, session: Session, vocab: WordPieceVocab) {
    this.#ort = ort;
    this.#session = session;
    this.#vocab = vocab;
  }

  static async load(modelDir: string) {
    const ort = requireOrt("onnxruntime-node") as Ort;
    const vocab = loadWordPieceVocab(
      NodeFS.readFileSync(NodePath.join(modelDir, "tokenizer.json"), "utf8"),
    );
    const session = await ort.InferenceSession.create(
      NodePath.join(modelDir, "onnx", "model_quantized.onnx"),
      { executionProviders: ["cpu"], graphOptimizationLevel: "all" },
    );
    return new TessReranker(ort, session, vocab);
  }

  /** One logit per passage; higher answers the query better. */
  async score(query: string, passages: readonly string[], batchSize = 16): Promise<number[]> {
    const head = wordPieceIds(query, this.#vocab, 64);
    const out: number[] = [];
    for (let start = 0; start < passages.length; start += batchSize) {
      const batch = passages.slice(start, start + batchSize);
      const rows = batch.map((p) => {
        const tail = wordPieceIds(p, this.#vocab, 320 - head.length + 1).slice(1);
        return { ids: [...head, ...tail], split: head.length };
      });
      const width = Math.max(...rows.map((r) => r.ids.length));
      const ids = new BigInt64Array(batch.length * width);
      const mask = new BigInt64Array(batch.length * width);
      const types = new BigInt64Array(batch.length * width);
      rows.forEach((row, r) =>
        row.ids.forEach((id, c) => {
          ids[r * width + c] = BigInt(id);
          mask[r * width + c] = 1n;
          if (c >= row.split) types[r * width + c] = 1n;
        }),
      );
      const shape = [batch.length, width];
      const result = await this.#session.run({
        input_ids: new this.#ort.Tensor("int64", ids, shape),
        attention_mask: new this.#ort.Tensor("int64", mask, shape),
        token_type_ids: new this.#ort.Tensor("int64", types, shape),
      });
      const logits = result[this.#session.outputNames[0]!]!.data as Float32Array;
      for (let r = 0; r < batch.length; r++) out.push(logits[r]!);
    }
    return out;
  }
}
