// oxlint-disable effecttsgo/node-builtin-import -- The standalone scan streams native JSONL files without requiring a platform layer.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type { UsageTokenTotals } from "@t3tools/contracts";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { MistralSettings } from "../settings.ts";
import { vibeHome } from "./local.ts";

function obj(x: unknown): Record<string, unknown> {
  return Predicate.isObject(x) ? x : {};
}
function text(x: unknown) {
  return typeof x === "string" ? x.trim() : "";
}

export function mistralRateModel(model: string): string {
  const id = model
    .trim()
    .toLowerCase()
    .replace(/^mistral\//, "");
  // Only aliases in Vibe's catalog are interchangeable. In particular, do
  // not price a Mistral-hosted third-party model at its publisher's rate.
  const aliases: Record<string, string> = {
    "mistral-medium-3.5": "mistral-medium-latest",
    "mistral-vibe-cli-latest": "mistral-medium-latest",
    "mistral-large-4-0-3": "mistral-large-4-0",
    "mistral-large-4": "mistral-large-4-0",
  };
  return `mistral/${aliases[id] ?? id}`;
}

interface Counts {
  input: number;
  cached: number;
  writes: number;
  output: number;
  reasoning: number;
}
interface Observation {
  seq: number;
  ms: number;
  counts: Counts;
}
interface Request extends Observation {
  id: string;
  model: string;
}

function counts(x: unknown, cumulative = false): Counts {
  const raw = obj(x);
  return {
    input: tokenCount(cumulative ? raw.inputTokens : raw.input_tokens),
    cached: tokenCount(cumulative ? raw.cachedInputTokens : raw.cached_input_tokens),
    writes: tokenCount(cumulative ? raw.cacheCreationTokens : raw.cache_write_tokens),
    output: tokenCount(cumulative ? raw.outputTokens : raw.output_tokens),
    reasoning: tokenCount(cumulative ? raw.reasoningTokens : raw.reasoning_tokens),
  };
}
function totals(n: Counts): UsageTokenTotals {
  return {
    uncachedInputTokens: Math.max(0, n.input - n.cached - n.writes),
    cachedInputTokens: n.cached,
    cacheCreationTokens: n.writes,
    outputTokens: n.output,
    reasoningTokens: Math.min(n.reasoning, n.output),
  };
}

interface FileStamp {
  path: string;
  size: number;
  mtimeMs: number;
}
const missing = (e: unknown) => obj(e).code === "ENOENT";
async function directories(dir: string) {
  return NodeFSP.readdir(dir, { withFileTypes: true }).catch((e) => {
    if (missing(e)) return [];
    throw e;
  });
}
async function stamp(path: string): Promise<FileStamp | undefined> {
  const s = await NodeFSP.lstat(path).catch((e) => {
    if (missing(e)) return undefined;
    throw e;
  });
  return s?.isFile() ? { path, size: s.size, mtimeMs: s.mtimeMs } : undefined;
}
const json = async (path: string) => obj(JSON.parse(await NodeFSP.readFile(path, "utf8")));

interface SessionFiles {
  meta: FileStamp;
  projections: FileStamp[];
  journals: FileStamp[];
}
async function sessionFiles(dir: string): Promise<SessionFiles | undefined> {
  const meta = await stamp(NodePath.join(dir, "meta.json"));
  if (!meta) return;
  const currentFile = await stamp(NodePath.join(dir, "CURRENT"));
  const current = currentFile ? text((await json(currentFile.path)).generation) : "";
  const currentGeneration = current ? Number(current) : undefined;
  const generations = (await directories(NodePath.join(dir, "generations"))).filter(
    (f) =>
      f.isDirectory() &&
      /^\d+$/.test(f.name) &&
      (currentGeneration === undefined || Number(f.name) <= currentGeneration),
  );
  const journals = (await directories(NodePath.join(dir, "journal"))).filter(
    (f) => f.isFile() && /^\d+\.jsonl$/.test(f.name),
  );
  const stamps = async (paths: string[]) =>
    (await Promise.all(paths.sort().map(stamp))).filter((s): s is FileStamp => !!s);
  return {
    meta,
    projections: await stamps(
      generations.map((f) => NodePath.join(dir, "generations", f.name, "projection-state.json")),
    ),
    journals: await stamps(journals.map((f) => NodePath.join(dir, "journal", f.name))),
  };
}

async function readSession(files: SessionFiles) {
  const meta = await json(files.meta.path);
  const sessionId = text(meta.session_id);
  if (!sessionId) throw new Error("Missing Vibe session id");
  const config = obj(meta.config);
  const fallbackModel = text(config.model_name) || text(config.active_model) || "unknown";
  const started = Date.parse(text(meta.start_time)) || files.meta.mtimeMs;
  let checkpoint: Observation | undefined;
  let oldest: Observation | undefined;
  let partial = false;
  const requests = new Map<string, Request>();
  function projection(state: unknown, seq: number) {
    const session = obj(obj(state).session);
    if (!session.tokenUsage || (session.id && session.id !== sessionId)) return;
    const point = {
      seq,
      ms: tokenCount(session.updatedAt) || started,
      counts: counts(session.tokenUsage, true),
    };
    if (!checkpoint || seq >= checkpoint.seq) checkpoint = point;
    if (!oldest || seq < oldest.seq) oldest = point;
  }
  for (const f of files.projections) {
    try {
      const p = await json(f.path);
      projection(p.snapshot, tokenCount(p.snapshot_sequence));
    } catch {
      partial = true;
    }
  }
  for (const f of files.journals) {
    const lines = NodeReadline.createInterface({
      input: NodeFS.createReadStream(f.path),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!line.includes('"tokenUsage"') && !line.includes('"completion_succeeded"')) continue;
      let j: Record<string, unknown>;
      try {
        j = obj(JSON.parse(line));
      } catch {
        partial = true;
        continue;
      }
      const seq = tokenCount(j.sequence);
      const payload = obj(j.payload);
      if (j.type === "projection_delta" && Array.isArray(payload.delta)) {
        for (const delta of payload.delta) projection(obj(delta).state, seq);
        continue;
      }
      if (j.type !== "core_input" && j.type !== "action_result") continue;
      const input = obj(payload.input);
      const action = obj(j.type === "core_input" ? input.command : payload.result);
      const result = obj(action.result);
      const id = text(action.action_id) || text(payload.action_id);
      if (action.type !== "completion_succeeded" || !result.usage || !id) continue;
      const existing = requests.get(id);
      if (existing && j.type !== "core_input") continue;
      requests.set(id, {
        id,
        seq: Math.min(existing?.seq ?? seq, seq),
        counts: counts(result.usage),
        model: text(result.model) || existing?.model || fallbackModel,
        ms: tokenCount(obj(input.determinism).time_unix_ms) || existing?.ms || f.mtimeMs,
      });
    }
  }
  const records: UsageRecord[] = [];
  function add(key: string, ms: number, model: string, n: Counts) {
    const value = totals(n);
    if (totalTokens(value) > 0)
      records.push({
        provider: "mistral",
        sessionId,
        timestampMs: ms,
        model,
        rateModel: mistralRateModel(model),
        totals: value,
        dedupeKey: `${sessionId}:${key}`,
        speed: "standard",
        reportedCostUsd: null,
      });
  }
  const remainder = checkpoint ? { ...checkpoint.counts } : undefined;
  for (const req of requests.values()) {
    add(`request:${req.id}`, req.ms, req.model, req.counts);
    if (!remainder || !checkpoint || req.seq > checkpoint.seq) continue;
    for (const k of ["input", "cached", "writes", "output", "reasoning"] as const) {
      remainder[k] = Math.max(0, remainder[k] - req.counts[k]);
    }
  }
  // Vibe rotates the prefix of its journal. Only the cumulative tokenUsage
  // survives rotation; contextUsage is the last completion, never a total.
  if (remainder) add("rotated", oldest?.ms ?? started, fallbackModel, remainder);
  return { records, partial };
}

export function makeMistralUsageReader() {
  const cache = new Map<string, { signature: string; records: UsageRecord[] }>();
  async function scanDirectory(dir: string, cutoff: number): Promise<ProviderUsageScan> {
    const files: { path: string; records: UsageRecord[] }[] = [];
    let partial = false;
    try {
      const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
      const present = new Set<string>();
      for (const entry of entries.filter((e) => e.isDirectory())) {
        const path = NodePath.join(dir, entry.name);
        present.add(path);
        try {
          const sources = await sessionFiles(path);
          if (!sources) continue;
          const signature = JSON.stringify([
            sources.meta,
            ...sources.projections,
            ...sources.journals,
          ]);
          let hit = cache.get(path);
          if (hit?.signature !== signature) {
            const session = await readSession(sources);
            hit = { signature, records: session.records };
            if (session.partial) partial = true;
            else cache.set(path, hit);
          }
          files.push({
            path: sources.meta.path,
            records: hit.records.filter((r) => r.timestampMs >= cutoff),
          });
        } catch {
          partial = true;
        }
      }
      for (const path of cache.keys())
        if (NodePath.dirname(path) === dir && !present.has(path)) cache.delete(path);
    } catch (e) {
      return { dir, files: null, status: missing(e) ? "missing" : "failed" };
    }
    return {
      dir,
      files,
      status: partial ? "partial" : "ok",
      ...(partial ? { message: "Some Mistral session history could not be read." } : {}),
    };
  }
  return {
    kind: "scan",
    provider: "mistral",
    rateModel: mistralRateModel,
    scan: ({ instances, windowStartMs, retentionCutoffMs }) =>
      Effect.promise(async () => {
        const roots = new Set<string>();
        for (const { environment } of instances) {
          const dir = NodePath.join(vibeHome(environment), "logs", "session", "unified");
          roots.add(await NodeFSP.realpath(dir).catch(() => dir));
        }
        return roots;
      }).pipe(
        Effect.flatMap((roots) =>
          Effect.forEach(
            roots,
            (dir) =>
              Effect.promise(() => scanDirectory(dir, Math.max(windowStartMs, retentionCutoffMs))),
            { concurrency: 2 },
          ),
        ),
      ),
  } satisfies ProviderUsageReader<MistralSettings, never>;
}

export const mistralUsageReader = makeMistralUsageReader();
