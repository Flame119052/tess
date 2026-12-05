// @effect-diagnostics nodeBuiltinImport:off -- The probe needs a working directory no project claims.
import * as NodeOS from "node:os";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveVibeBinary } from "./local.ts";

/** Vibe answers `/usage` from its own plan state, so one probe costs about a second. */
const PROBE_TIMEOUT = "10 seconds";
const INITIALIZE_ID = 1;
const SESSION_ID = 2;
const PROMPT_ID = 3;

export interface VibePlanUsage {
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

const isoMillis = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const MONTHS = new Map(
  [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ].flatMap((name, index) => [
    [name, index + 1] as const,
    [name.slice(0, 3), index + 1] as const,
    [`${name.slice(0, 3)}.`, index + 1] as const,
  ]),
);

function daysInMonth(year: number, month: number) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

function utcDate(year: number, month: number, day: number, hour = 0, minute = 0, second = 0) {
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe({ year, month, day, hour, minute, second }));
}

function monthDayYear(value: string) {
  const match = /([A-Za-z]{3,9}\.?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/.exec(value);
  const month = match ? MONTHS.get(match[1]!.toLowerCase()) : undefined;
  return match && month ? utcDate(Number(match[3]), month, Number(match[2])) : undefined;
}

function dayMonthYear(value: string) {
  const match = /(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9}\.?),?\s+(\d{4})/.exec(value);
  const month = match ? MONTHS.get(match[2]!.toLowerCase()) : undefined;
  return match && month ? utcDate(Number(match[3]), month, Number(match[1])) : undefined;
}

function isoDateTime(value: string) {
  const match =
    /(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/.exec(
      value,
    );
  if (!match) return undefined;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(match[0])) {
    const time = Date.parse(match[0]);
    return Number.isFinite(time) ? isoMillis(time) : undefined;
  }
  return utcDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
    Number(match[6] ?? 0),
  );
}

function absoluteDate(value: string) {
  return isoDateTime(value) ?? dayMonthYear(value) ?? monthDayYear(value);
}

/**
 * The reset date in Vibe's `/usage` reply. Only what follows a reset phrase is considered, so a
 * date elsewhere in the sentence cannot become the reset.
 */
export function vibePlanResetAt(text: string): string | undefined {
  const phrase = /\b(?:resets?|renew(?:s|al)?|refreshes?|valid\s+until)\b/i.exec(text);
  const from = phrase ? phrase.index + phrase[0].length : 0;
  return absoluteDate(text.slice(from, from + 64));
}

const PERCENT_USED = /(\d{1,3}(?:[.,]\d+)?)\s*(?:%|percent)\s*(?:of\s+[^.;]{0,24}?)?\s*used\b/i;
const PLAN_PERCENT = /\bplan\b[^%]{0,40}?(\d{1,3}(?:[.,]\d+)?)\s*(?:%|percent)/i;
const ANY_PERCENT = /(\d{1,3}(?:[.,]\d+)?)\s*(?:%|percent)/i;

/** Vibe's `/usage` reply as a window reading, or `undefined` when it carries no percentage. */
export function parseVibePlanUsage(text: string): VibePlanUsage | undefined {
  for (const pattern of [PERCENT_USED, PLAN_PERCENT, ANY_PERCENT]) {
    const match = pattern.exec(text);
    if (!match) continue;
    const usedPercent = Number(match[1]!.replace(",", "."));
    if (!Number.isFinite(usedPercent)) continue;
    const resetsAt = vibePlanResetAt(text);
    return { usedPercent: clampPercent(usedPercent), ...(resetsAt ? { resetsAt } : {}) };
  }
  return undefined;
}

function agentMessageText(params: unknown): string | undefined {
  if (!Predicate.isObject(params)) return undefined;
  const update = params.update;
  if (!Predicate.isObject(update) || update.sessionUpdate !== "agent_message_chunk")
    return undefined;
  const content = update.content;
  if (!Predicate.isObject(content) || typeof content.text !== "string") return undefined;
  return content.text;
}

function sessionId(result: unknown): string | undefined {
  if (!Predicate.isObject(result)) return undefined;
  const id = result.sessionId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

function decodeMessage(line: string): Message | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!Predicate.isObject(parsed)) return undefined;
    return {
      ...(typeof parsed.id === "number" ? { id: parsed.id } : {}),
      ...(typeof parsed.method === "string" ? { method: parsed.method } : {}),
      ...("params" in parsed ? { params: parsed.params } : {}),
      ...("result" in parsed ? { result: parsed.result } : {}),
      ...("error" in parsed ? { error: parsed.error } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The one ACP exchange that reads Vibe's plan: initialize, `session/new`, then `/usage`. A slash
 * command never reaches a model, so this asks the agent's own state for a number.
 */
const exchange = Effect.fn("Mistral.vibePlanExchange")(function* (
  binary: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd = NodeOS.tmpdir();
  const child = yield* spawner.spawn(
    ChildProcess.make(binary, [], {
      env: providerProbeEnvironment(env),
      // Nothing about a project decides a plan reading, so the probe takes no project's config.
      cwd,
      forceKillAfter: "1 second",
    }),
  );
  const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const reply = yield* Deferred.make<string>();
  const encoder = new TextEncoder();
  const chunks: string[] = [];

  const send = (message: object) =>
    Queue.offer(
      outgoing,
      encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
    ).pipe(Effect.asVoid);

  yield* Stream.fromQueue(outgoing).pipe(Stream.run(child.stdin), Effect.ignore, Effect.forkScoped);
  // Drained, never logged: an agent's stderr can carry prompts or credentials.
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);

  const handle = (line: string) =>
    Effect.suspend(() => {
      const message = decodeMessage(line);
      if (message === undefined) return Effect.void;
      if (message.method !== undefined) {
        if (message.id !== undefined) {
          // An agent may ask its client something; answering keeps it from waiting on us.
          return send({ id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        const text = agentMessageText(message.params);
        if (text !== undefined) chunks.push(text);
        return Effect.void;
      }
      if (message.error !== undefined) return Deferred.succeed(reply, chunks.join(""));
      if (message.id === INITIALIZE_ID) {
        return send({ id: SESSION_ID, method: "session/new", params: { cwd, mcpServers: [] } });
      }
      if (message.id === SESSION_ID) {
        const id = sessionId(message.result);
        if (id === undefined) return Deferred.succeed(reply, chunks.join(""));
        return send({
          id: PROMPT_ID,
          method: "session/prompt",
          params: { sessionId: id, prompt: [{ type: "text", text: "/usage" }] },
        });
      }
      if (message.id === PROMPT_ID) return Deferred.succeed(reply, chunks.join(""));
      return Effect.void;
    });

  yield* send({
    id: INITIALIZE_ID,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "t3-code", version: "1.0.0" },
    },
  });
  yield* Effect.raceFirst(
    child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(handle)),
    Deferred.await(reply).pipe(Effect.asVoid),
  );
  return yield* Option.match(yield* Deferred.poll(reply), {
    onNone: () => Effect.undefined,
    onSome: (answered) => answered,
  });
});

export interface VibePlanProbeInput {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly timeout?: Duration.Input | undefined;
}

/**
 * Vibe's `/usage` reply text, or `undefined` when the agent could not be run or did not answer.
 * The exchange owns a scope, so the child is killed on timeout, failure and success alike.
 */
export const readVibePlanText = Effect.fn("Mistral.readVibePlanText")(function* (
  input: VibePlanProbeInput,
) {
  const binary = yield* Effect.promise(() =>
    resolveVibeBinary(input.binaryPath, input.env, input.platform, input.arch),
  );
  const answer = yield* exchange(binary, input.env).pipe(
    Effect.scoped,
    Effect.timeout(input.timeout ?? PROBE_TIMEOUT),
    Effect.option,
  );
  return Option.getOrUndefined(answer)?.trim() || undefined;
});
