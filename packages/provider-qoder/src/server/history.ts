import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import {
  tokenCount,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import * as Path from "effect/Path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { QoderSettings } from "../settings.ts";
import { readQoderPromptQuota } from "./usage.ts";

const digest = (value: string) => bytesToHex(sha256(value));
const directory = (path: Path.Path, stateDir: string, instanceId: ProviderInstanceId) =>
  path.join(stateDir, "qoder-usage", digest(instanceId));
const count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Sample = Schema.Struct({
  timestampMs: count,
  sessionId: Schema.String,
  model: Schema.String,
  uncachedInputTokens: count,
  cachedInputTokens: count,
  cacheCreationTokens: count,
  outputTokens: count,
  reasoningTokens: count,
  reportedCredits: Schema.optional(count),
});
const parseSample = Schema.decodeUnknownOption(Sample);
const encodeSample = Schema.encodeEffect(Schema.fromJsonString(Sample));
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Sample));

function asRecords(parsed: Option.Option<typeof Sample.Type>): UsageRecord[] {
  if (Option.isNone(parsed)) return [];
  const { timestampMs, sessionId, model, reportedCredits, ...totals } = parsed.value;
  if (!sessionId || !model.trim()) return [];
  return [
    {
      provider: "qoder",
      timestampMs,
      sessionId,
      model,
      totals,
      speed: "standard",
      reportedCostUsd: null,
      ...(reportedCredits === undefined ? {} : { reportedCredits }),
      dedupeKey: null,
    },
  ];
}

export const qoderUsageReader = {
  kind: "transcripts",
  provider: "qoder",
  directories: ({ instanceId, stateDir }) =>
    Effect.map(Path.Path, (path) =>
      stateDir ? [{ dir: directory(path, stateDir, instanceId) }] : [],
    ),
  format: {
    usageMarkers: ['"uncachedInputTokens"'],
    selectFields: {
      timestampMs: true,
      sessionId: true,
      model: true,
      uncachedInputTokens: true,
      cachedInputTokens: true,
      cacheCreationTokens: true,
      outputTokens: true,
      reasoningTokens: true,
      reportedCredits: true,
    },
    parseLine: (line) => asRecords(parseJson(line)),
    parseProjected: (value) => asRecords(parseSample(value)),
  },
} satisfies ProviderUsageReader<QoderSettings, Path.Path>;

type Observation = Parameters<NonNullable<AcpAdapterV2Flavor["onPromptUsage"]>>[0];

export function makeQoderMeter() {
  // Native Qoder resume is disabled. A new ACP session starts at zero, but a later gap or
  // counter reset has no reliable baseline. Never charge the cumulative total twice.
  const runtimes = new WeakMap<object, Map<string, number | undefined>>();
  return (event: Observation, allowed: boolean, timestampMs: number) => {
    const sessions = runtimes.get(event.lifetime) ?? new Map<string, number | undefined>();
    runtimes.set(event.lifetime, sessions);
    const sessionId = digest(event.sessionId);
    const previous = sessions.has(sessionId) ? sessions.get(sessionId) : 0;
    if (!allowed) {
      sessions.set(sessionId, undefined);
      return null;
    }
    const quota = readQoderPromptQuota(event.meta);
    const total = quota?.creditsHistoryIncomplete ? undefined : quota?.sessionCredits;
    sessions.set(sessionId, total);
    const delta =
      total !== undefined && previous !== undefined && total >= previous
        ? total - previous
        : undefined;
    const usage = event.usage;
    if (!usage && !delta) return null;
    const outputTokens = tokenCount(usage?.outputTokens);
    return {
      timestampMs,
      sessionId,
      model: event.model,
      uncachedInputTokens: tokenCount(usage?.inputTokens),
      cachedInputTokens: tokenCount(usage?.cachedReadTokens),
      cacheCreationTokens: tokenCount(usage?.cachedWriteTokens),
      outputTokens,
      reasoningTokens: Math.min(outputTokens, tokenCount(usage?.thoughtTokens)),
      ...(delta === undefined ? {} : { reportedCredits: delta }),
    } satisfies typeof Sample.Type;
  };
}

export function makeQoderRecorder({
  fileSystem,
  path,
  stateDir,
  instanceId,
  allowed,
}: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly stateDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly allowed: Effect.Effect<boolean>;
}): NonNullable<AcpAdapterV2Flavor["onPromptUsage"]> {
  const measure = makeQoderMeter();
  const dir = directory(path, stateDir, instanceId);
  return Effect.fn("QoderUsage.record")(
    function* (event) {
      const record = measure(event, yield* allowed, yield* Clock.currentTimeMillis);
      if (!record) return;
      const day = DateTime.formatIsoDate(DateTime.makeUnsafe(record.timestampMs));
      yield* fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 });
      yield* fileSystem.writeFileString(
        path.join(dir, day + ".jsonl"),
        (yield* encodeSample(record)) + "\n",
        {
          flag: "a",
          mode: 0o600,
        },
      );
    },
    Effect.catch(() => Effect.logWarning("Could not record Qoder usage.")),
  );
}
