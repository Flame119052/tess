import { ENVIRONMENT_TTS_STREAM_SAMPLE_RATE } from "@t3tools/contracts";
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalRandom:off cryptoRandomUUID:off - isolated ONNX TTS worker and system fallback need killable child process boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TtsEngineKind } from "@t3tools/contracts";
import type { KokoroRenderPlan } from "./kokoroDirection.ts";
import { encodeWavPcm16 } from "@t3tools/shared/tts";

// Exact IPA vocabulary from onnx-community/Kokoro-82M-v1.0-ONNX tokenizer.json
// (shared by Kokoro-82M and StyleTTS2-derived KittenTTS ONNX models).
const KOKORO_VOCAB: Readonly<Record<string, number>> = {
  $: 0,
  ";": 1,
  ":": 2,
  ",": 3,
  ".": 4,
  "!": 5,
  "?": 6,
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Kokoro tokenizer vocabulary token ID 9
  "\u2014": 9,
  "…": 10,
  '"': 11,
  "(": 12,
  ")": 13,
  "“": 14,
  "”": 15,
  " ": 16,
  "\u0303": 17,
  ʣ: 18,
  ʥ: 19,
  ʦ: 20,
  ʨ: 21,
  ᵝ: 22,
  ꭧ: 23,
  A: 24,
  I: 25,
  O: 31,
  Q: 33,
  S: 35,
  T: 36,
  W: 39,
  Y: 41,
  ᵊ: 42,
  a: 43,
  b: 44,
  c: 45,
  d: 46,
  e: 47,
  f: 48,
  h: 50,
  i: 51,
  j: 52,
  k: 53,
  l: 54,
  m: 55,
  n: 56,
  o: 57,
  p: 58,
  q: 59,
  r: 60,
  s: 61,
  t: 62,
  u: 63,
  v: 64,
  w: 65,
  x: 66,
  y: 67,
  z: 68,
  ɑ: 69,
  ɐ: 70,
  ɒ: 71,
  æ: 72,
  β: 75,
  ɔ: 76,
  ɕ: 77,
  ç: 78,
  ɖ: 80,
  ð: 81,
  ʤ: 82,
  ə: 83,
  ɚ: 85,
  ɛ: 86,
  ɜ: 87,
  ɟ: 90,
  ɡ: 92,
  ɥ: 99,
  ɨ: 101,
  ɪ: 102,
  ʝ: 103,
  ɯ: 110,
  ɰ: 111,
  ŋ: 112,
  ɳ: 113,
  ɲ: 114,
  ɴ: 115,
  ø: 116,
  ɸ: 118,
  θ: 119,
  œ: 120,
  ɹ: 123,
  ɾ: 125,
  ɻ: 126,
  ʁ: 128,
  ɽ: 129,
  ʂ: 130,
  ʃ: 131,
  ʈ: 132,
  ʧ: 133,
  ʊ: 135,
  ʋ: 136,
  ʌ: 138,
  ɣ: 139,
  ɤ: 140,
  χ: 142,
  ʎ: 143,
  ʒ: 147,
  ʔ: 148,
  ˈ: 156,
  ˌ: 157,
  ː: 158,
  ʰ: 162,
  ʲ: 164,
  "↓": 169,
  "→": 171,
  "↗": 172,
  "↘": 173,
  ᵻ: 177,
};

const ttsWorkerEntry = `
import * as fs from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";

const VOCAB = ${JSON.stringify(KOKORO_VOCAB)};
const STYLE_DIM = 256;
const MAX_PHONEME_TOKENS = 510;
const SAMPLE_RATE = ${ENVIRONMENT_TTS_STREAM_SAMPLE_RATE};

let ort;
let phonemizer;
let session;
let engineKind;
const voiceCache = new Map();
let npzVoices = null;
// A render's workspace is freed before it replies, so one reading is optimistic. Keep the high
// water mark: the memory coordinator decides whether to unload from it.
let peakRssBytes = 0;

function reportRssBytes() {
  const rss = process.memoryUsage().rss;
  if (rss > peakRssBytes) peakRssBytes = rss;
  return peakRssBytes;
}

async function loadPackage(name) {
  const pkgPath = findPackageJSON(name, baseUrl);
  if (!pkgPath) throw new Error("Required TTS runtime package not found: " + name);
  const req = createRequire(pkgPath);
  try {
    return req(name);
  } catch {
    return await import(pkgPath);
  }
}

async function loadPhonemizer() {
  if (phonemizer) return phonemizer;
  const pkgPath = findPackageJSON("phonemizer", baseUrl);
  if (!pkgPath) throw new Error("Required phonemizer package not found.");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  const entry = typeof pkg.module === "string" ? pkg.module : (pkg.main || "dist/phonemizer.js");
  phonemizer = await import(new URL(entry, "file://" + pkgPath).href);
  return phonemizer;
}

// Minimal ZIP/NPZ reader for KittenTTS voices.npz (uncompressed or deflate .npy float32 entries).
function parseNpz(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const result = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.byteLength) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const compression = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const name = new TextDecoder().decode(buffer.subarray(nameStart, nameStart + nameLength));
    const dataStart = nameStart + nameLength + extraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    offset = dataStart + compressedSize;
    const entryBytes = compression === 8 ? zlib.inflateRawSync(raw) : raw;
    if (!name.endsWith(".npy")) continue;
    const key = name.slice(0, -4);
    const npyView = new DataView(entryBytes.buffer, entryBytes.byteOffset, entryBytes.byteLength);
    const major = npyView.getUint8(6);
    const headerLen = major === 1 ? npyView.getUint16(8, true) : npyView.getUint32(8, true);
    const payloadOffset = (major === 1 ? 10 : 12) + headerLen;
    const floatBytes = entryBytes.subarray(payloadOffset);
    const aligned = new Uint8Array(floatBytes.byteLength);
    aligned.set(floatBytes);
    result.set(key, new Float32Array(aligned.buffer));
  }
  return result;
}

function tokenizePhonemes(phonemes) {
  const ids = [0];
  for (const ch of phonemes) {
    const id = VOCAB[ch];
    if (id !== undefined) {
      ids.push(id);
      if (ids.length >= MAX_PHONEME_TOKENS - 1) break;
    }
  }
  ids.push(0);
  return ids;
}

async function textToPhonemes(text, accent) {
  const ph = await loadPhonemizer();
  const lang = accent === "uk" ? "en-gb" : "en-us";
  const parts = await ph.phonemize(text, lang);
  const joined = Array.isArray(parts) ? parts.join(" ") : String(parts ?? "");
  return joined.trim();
}

async function resolveStyleVector(voicePath, voiceId, tokenCount) {
  if (engineKind === "kitten-onnx") {
    if (!npzVoices) {
      const buf = await fs.readFile(voicePath);
      npzVoices = parseNpz(buf);
    }
    const vec = npzVoices.get(voiceId) ?? npzVoices.values().next().value;
    if (!vec) throw new Error("KittenTTS voice pack is empty.");
    return vec.length >= STYLE_DIM ? vec.subarray(0, STYLE_DIM) : vec;
  }
  let raw = voiceCache.get(voicePath);
  if (!raw) {
    const buf = await fs.readFile(voicePath);
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    raw = new Float32Array(copy.buffer);
    voiceCache.set(voicePath, raw);
  }
  const styleIndex = Math.min(Math.max(0, tokenCount - 2), Math.floor(raw.length / STYLE_DIM) - 1);
  const start = styleIndex * STYLE_DIM;
  return raw.subarray(start, start + STYLE_DIM);
}

async function resolveDirectedStyleVector(voicePath, voiceId, tokenCount, blend) {
  const base = await resolveStyleVector(voicePath, voiceId, tokenCount);
  if (!blend || typeof blend.voicePath !== "string" || typeof blend.voiceId !== "string") return base;
  const target = await resolveStyleVector(blend.voicePath, blend.voiceId, tokenCount);
  const weight = Math.max(0, Math.min(0.5, Number(blend.weight) || 0));
  if (weight === 0 || target.length !== base.length) return base;
  const mixed = new Float32Array(base.length);
  for (let index = 0; index < base.length; index += 1) {
    mixed[index] = base[index] * (1 - weight) + target[index] * weight;
  }
  return mixed;
}

function silenceSamples(ms) {
  return new Float32Array(Math.max(0, Math.round((Number(ms) || 0) * SAMPLE_RATE / 1000)));
}

function concatPcm(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Float32Array(length);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

function trimEdgeSilence(pcm) {
  const threshold = 0.004;
  let start = 0;
  while (start < pcm.length && Math.abs(pcm[start]) < threshold) start += 1;
  let end = pcm.length;
  while (end > start && Math.abs(pcm[end - 1]) < threshold) end -= 1;
  const trimmed = Float32Array.from(pcm.subarray(start, end));
  const fadeLength = Math.min(Math.floor(SAMPLE_RATE * 0.008), Math.floor(trimmed.length / 2));
  for (let index = 0; index < fadeLength; index += 1) {
    const gain = 0.5 - 0.5 * Math.cos((Math.PI * index) / fadeLength);
    trimmed[index] *= gain;
    trimmed[trimmed.length - 1 - index] *= gain;
  }
  return trimmed;
}

function limitPeak(pcm) {
  let peak = 0;
  for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
  if (peak <= 0.98) return pcm;
  const scale = 0.98 / peak;
  const limited = new Float32Array(pcm.length);
  for (let index = 0; index < pcm.length; index += 1) limited[index] = pcm[index] * scale;
  return limited;
}

async function synthesizePcmSegment(input) {
  const accent = input.voiceId?.startsWith("b") ? "uk" : "us";
  const phonemes = await textToPhonemes(input.text, accent);
  const tokenIds = tokenizePhonemes(phonemes || input.text.toLowerCase());
  const style = await resolveDirectedStyleVector(
    input.voicePath,
    input.voiceId,
    tokenIds.length,
    input.voiceBlend,
  );
  const inputIds = BigInt64Array.from(tokenIds, (id) => BigInt(id));
  const feeds = {};
  const inputNames = session.inputNames;
  const tokensName = inputNames.includes("input_ids") ? "input_ids" : inputNames[0];
  const styleName = inputNames.includes("style") ? "style" : inputNames[1];
  const speedName = inputNames.includes("speed") ? "speed" : inputNames[2];
  const rate = Math.max(0.5, Math.min(2, Number(input.rate) || 1));
  feeds[tokensName] = new ort.Tensor("int64", inputIds, [1, tokenIds.length]);
  feeds[styleName] = new ort.Tensor("float32", Float32Array.from(style), [1, style.length]);
  feeds[speedName] = new ort.Tensor("float32", Float32Array.from([rate]), [1]);
  const outputs = await session.run(feeds);
  const outputKey = session.outputNames[0];
  const tensor = outputs[outputKey];
  return Float32Array.from(tensor.data);
}

process.on("message", async (message) => {
  try {
    if (message.kind === "load") {
      ort = await loadPackage("onnxruntime-node");
      engineKind = message.engine;
      voiceCache.clear();
      npzVoices = null;
      session = await ort.InferenceSession.create(message.modelPath, {
        executionProviders: ["cpu"],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
        graphOptimizationLevel: "all",
        // The arena reuses one workspace; without it every segment asks for a fresh one and peak
        // RSS climbs to ~510 MB instead of ~377 MB. The audio is byte-identical either way.
        enableMemPattern: false,
        enableCpuMemArena: true,
      });
      process.send({
        type: "t3-tts-reply",
        ok: true,
        inputNames: session.inputNames,
        outputNames: session.outputNames,
        rssBytes: reportRssBytes(),
      });
    } else if (message.kind === "synthesize") {
      let pcm;
      const plan = message.renderPlan;
      if (plan && Array.isArray(plan.segments) && plan.segments.length > 0) {
        const parts = [];
        if (plan.leadingSilenceMs > 0) parts.push(silenceSamples(plan.leadingSilenceMs));
        for (const segment of plan.segments) {
          const segmentPcm = await synthesizePcmSegment({
            text: segment.text,
            voiceId: message.voiceId,
            voicePath: message.voicePath,
            voiceBlend: segment.voiceBlend,
            rate: (message.rate ?? 1) * (segment.rateScale ?? 1),
          });
          parts.push(trimEdgeSilence(segmentPcm));
          if (segment.trailingSilenceMs > 0) parts.push(silenceSamples(segment.trailingSilenceMs));
        }
        if (plan.trailingSilenceMs > 0) parts.push(silenceSamples(plan.trailingSilenceMs));
        pcm = limitPeak(concatPcm(parts));
      } else {
        pcm = await synthesizePcmSegment({
          text: message.text,
          voiceId: message.voiceId,
          voicePath: message.voicePath,
          rate: message.rate ?? 1,
        });
      }
      process.send({
        type: "t3-tts-reply",
        ok: true,
        pcm,
        sampleRate: SAMPLE_RATE,
        rssBytes: reportRssBytes(),
      });
    }
  } catch (error) {
    process.send({
      type: "t3-tts-reply",
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});

process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

type TtsReply = {
  readonly type: "t3-tts-reply";
  readonly ok: boolean;
  readonly pcm?: Float32Array;
  readonly sampleRate?: number;
  readonly rssBytes?: number;
  readonly error?: string;
};

export type LoadedTtsWorker = {
  readonly engine: Exclude<TtsEngineKind, "system">;
  readonly synthesize: (input: {
    readonly text: string;
    readonly voiceId: string;
    readonly voicePath: string;
    readonly rate: number;
    readonly renderPlan?: KokoroRenderPlan;
  }) => Promise<Uint8Array<ArrayBuffer>>;
  readonly rssBytes: () => number;
  readonly dispose: () => Promise<void>;
};

/**
 * The highest RSS reported so far. A render's workspace is released before it answers, so the
 * latest reading under-reports what the process is charged for; unload decisions use the peak.
 */
export const peakRssBytes = (current: number, reported: number | undefined) =>
  typeof reported === "number" && reported > current ? reported : current;

/**
 * The child-process source for the ONNX worker, as it is spawned. Exported so its session options
 * and peak-RSS reporting are checked without loading a model.
 */
export const ttsWorkerSource = ttsWorkerEntry;

/**
 * Loads an ONNX TTS model (Kokoro-82M or KittenTTS Nano) inside an isolated child process.
 * Uses the CPU memory arena and a bounded thread count to keep peak RSS well under budget.
 */
export async function loadNativeTtsWorker(input: {
  readonly engine: Exclude<TtsEngineKind, "system">;
  readonly modelPath: string;
  readonly signal: AbortSignal;
  readonly startupSignal?: AbortSignal;
}): Promise<LoadedTtsWorker> {
  input.signal.throwIfAborted();
  input.startupSignal?.throwIfAborted();
  const loader = `const baseUrl = ${JSON.stringify(import.meta.url)};\n${ttsWorkerEntry}`;
  const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", loader], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    serialization: "advanced",
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
    },
  });

  let stopped = false;
  let lastRssBytes = 0;
  let pending: ReturnType<typeof Promise.withResolvers<TtsReply>> | undefined;
  const exited = Promise.withResolvers<void>();

  const fail = (error: Error) => {
    stopped = true;
    pending?.reject(error);
    pending = undefined;
  };
  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  child.on("exit", (code, exitSignal) => {
    fail(new Error(`TTS process exited (${exitSignal ?? code}).`));
    input.signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("type" in message) ||
      message.type !== "t3-tts-reply"
    ) {
      return;
    }
    const reply = message as TtsReply;
    lastRssBytes = peakRssBytes(lastRssBytes, reply.rssBytes);
    const request = pending;
    pending = undefined;
    if (reply.ok) request?.resolve(reply);
    else request?.reject(new Error(reply.error ?? "Native TTS failed."));
  });

  function stop() {
    fail(new Error("TTS process stopped."));
    child.kill("SIGKILL");
  }

  input.signal.addEventListener("abort", stop, { once: true });
  if (input.signal.aborted) stop();

  const send = (message: object) => {
    if (stopped) return Promise.reject(new Error("TTS process stopped."));
    if (pending) return Promise.reject(new Error("TTS process is busy."));
    const request = Promise.withResolvers<TtsReply>();
    pending = request;
    child.send(message, (error) => {
      if (error) {
        request.reject(error);
        if (pending === request) pending = undefined;
      }
    });
    return request.promise;
  };

  const dispose = async () => {
    stop();
    await exited.promise;
  };

  try {
    input.startupSignal?.addEventListener("abort", stop, { once: true });
    if (input.startupSignal?.aborted) stop();
    await send({ kind: "load", engine: input.engine, modelPath: input.modelPath });
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    input.startupSignal?.removeEventListener("abort", stop);
  }

  return {
    engine: input.engine,
    synthesize: async ({ text, voiceId, voicePath, rate, renderPlan }) => {
      const reply = await send({ kind: "synthesize", text, voiceId, voicePath, rate, renderPlan });
      if (!(reply.pcm instanceof Float32Array)) {
        throw new Error("Invalid TTS worker response.");
      }
      return encodeWavPcm16(reply.pcm, reply.sampleRate ?? ENVIRONMENT_TTS_STREAM_SAMPLE_RATE);
    },
    rssBytes: () => lastRssBytes,
    dispose,
  };
}

/**
 * Zero-RAM macOS native speech synthesis fallback via `/usr/bin/say` (AVSpeechSynthesizer / NSSpeechSynthesizer).
 */
export async function synthesizeWithMacOsSay(input: {
  readonly text: string;
  readonly voiceId: string;
  readonly rate: number;
  readonly signal: AbortSignal;
}): Promise<Uint8Array<ArrayBuffer>> {
  input.signal.throwIfAborted();
  const tempFile = NodePath.join(NodeOS.tmpdir(), `t3-tts-${crypto.randomUUID()}.wav`);
  const wpm = Math.round(Math.max(100, Math.min(360, 185 * input.rate)));
  const voiceName = input.voiceId.startsWith("system:")
    ? input.voiceId.slice("system:".length)
    : undefined;
  const args = [
    ...(voiceName && voiceName !== "default" ? ["-v", voiceName] : []),
    "-r",
    String(wpm),
    "--file-format=WAVE",
    "--data-format=LEI16@24000",
    "-o",
    tempFile,
    input.text,
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      const child = NodeChildProcess.spawn("/usr/bin/say", args, {
        stdio: ["ignore", "ignore", "pipe"],
      });
      const onAbort = () => {
        child.kill("SIGKILL");
        reject(new Error("TTS synthesis cancelled."));
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        input.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("exit", (code) => {
        input.signal.removeEventListener("abort", onAbort);
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `macOS say exited with code ${code}`));
      });
    });
    const bytes = await NodeFSP.readFile(tempFile);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
  } finally {
    await NodeFSP.rm(tempFile, { force: true }).catch(() => undefined);
  }
}
