// oxlint-disable effecttsgo/node-builtin-import -- onnxruntime and the tokenizer load from local files synchronously; this is a plain adapter, not Effect code.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { loadWordPieceVocab, wordPieceIds, type WordPieceVocab } from "@t3tools/tess-kernel";

type Ort = typeof import("onnxruntime-node");
type Session = Awaited<ReturnType<Ort["InferenceSession"]["create"]>>;
const requireOrt = NodeModule.createRequire(import.meta.url);

// bge-small-en-v1.5 retrieval convention: queries carry this instruction, passages do not.
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

export interface TessEmbedderInfo {
  readonly modelId: string;
  readonly dimensions: number;
  readonly modelBytes: number;
}

/**
 * Local sentence embedder (bge-small-en-v1.5, int8 ONNX, CLS pooling, L2-normalized).
 * Runs fully on this machine; nothing is sent anywhere.
 */
export class TessEmbedder {
  readonly info: TessEmbedderInfo;
  readonly #session: Session;
  readonly #ort: Ort;
  readonly #vocab: WordPieceVocab;
  readonly #maxTokens: number;

  private constructor(ort: Ort, session: Session, vocab: WordPieceVocab, info: TessEmbedderInfo) {
    this.#ort = ort;
    this.#session = session;
    this.#vocab = vocab;
    this.info = info;
    this.#maxTokens = 256;
  }

  static async load(modelDir: string, options: { readonly quantized?: boolean } = {}) {
    const ort = requireOrt("onnxruntime-node") as Ort;
    const file = NodePath.join(
      modelDir,
      "onnx",
      options.quantized === false ? "model.onnx" : "model_quantized.onnx",
    );
    const vocab = loadWordPieceVocab(
      NodeFS.readFileSync(NodePath.join(modelDir, "tokenizer.json"), "utf8"),
    );
    const session = await ort.InferenceSession.create(file, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
    });
    return new TessEmbedder(ort, session, vocab, {
      modelId: `${NodePath.basename(modelDir)}${options.quantized === false ? "" : "-int8"}`,
      dimensions: 384,
      modelBytes: NodeFS.statSync(file).size,
    });
  }

  async embedQuery(text: string) {
    const [vector] = await this.embed([BGE_QUERY_PREFIX + text]);
    return vector!;
  }

  async embedPassages(texts: readonly string[]) {
    return this.embed(texts);
  }

  async embed(texts: readonly string[], batchSize = 16): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize);
      const encoded = batch.map((text) => wordPieceIds(text, this.#vocab, this.#maxTokens));
      const width = Math.max(...encoded.map((ids) => ids.length));
      const ids = new BigInt64Array(batch.length * width);
      const mask = new BigInt64Array(batch.length * width);
      encoded.forEach((row, r) =>
        row.forEach((id, c) => {
          ids[r * width + c] = BigInt(id);
          mask[r * width + c] = 1n;
        }),
      );
      const shape = [batch.length, width];
      const feeds: Record<string, InstanceType<Ort["Tensor"]>> = {
        input_ids: new this.#ort.Tensor("int64", ids, shape),
        attention_mask: new this.#ort.Tensor("int64", mask, shape),
      };
      if (this.#session.inputNames.includes("token_type_ids")) {
        feeds.token_type_ids = new this.#ort.Tensor(
          "int64",
          new BigInt64Array(batch.length * width),
          shape,
        );
      }
      const result = await this.#session.run(feeds);
      const hidden = result[this.#session.outputNames[0]!]!;
      const data = hidden.data as Float32Array;
      const dims = Number(hidden.dims[2]);
      for (let r = 0; r < batch.length; r++) {
        const cls = data.slice(r * width * dims, r * width * dims + dims);
        let norm = 0;
        for (const v of cls) norm += v * v;
        norm = Math.sqrt(norm) || 1;
        for (let i = 0; i < cls.length; i++) cls[i] = cls[i]! / norm;
        out.push(cls);
      }
    }
    return out;
  }
}
