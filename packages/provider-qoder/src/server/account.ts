import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ServerProviderModel, ServerProviderUsageLimits } from "@t3tools/contracts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { qoderModelsFromModelInfo } from "./models.ts";
import { qoderUsageLimits, readQoderUsageInfo } from "./usage.ts";

export class QoderControlError extends Schema.TaggedError<QoderControlError>()(
  "QoderControlError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface QoderControlReport {
  readonly models: ReadonlyArray<unknown>;
  readonly usageInfo: unknown;
  readonly personalFingerprint?: string;
}

type AccountApi = Pick<
  Awaited<ReturnType<typeof import("@qoder-ai/qoder-agent-sdk").startDaemon>>,
  "getUsageInfo" | "getModels" | "stop"
>;

const openAccount = async (input: {
  command: string;
  environment: NodeJS.ProcessEnv;
}): Promise<AccountApi> => {
  const { startDaemon } = await import("@qoder-ai/qoder-agent-sdk");
  const token = input.environment.QODER_PERSONAL_ACCESS_TOKEN;
  return startDaemon({
    launchMode: "process",
    pathToQoderCLIExecutable: input.command,
    env: input.environment,
    initializeTimeoutMs: 12_000,
    auth: token ? { type: "accessToken", accessToken: token } : { type: "qodercli" },
    stderr: () => {},
  });
};

export const readQoderControlReport = Effect.fn("QoderAccount.readControlReport")(
  (
    input: Parameters<typeof openAccount>[0] & { readonly includeUsage?: boolean },
    open: typeof openAccount = openAccount,
  ) =>
    Effect.tryPromise({
      try: async (signal): Promise<QoderControlReport> => {
        const daemon = await open(input);
        let stopping: Promise<void> | undefined;
        const stop = () => (stopping ??= daemon.stop().catch(() => {}));
        signal.addEventListener("abort", stop, { once: true });
        try {
          signal.throwIfAborted();
          const includeUsage = input.includeUsage !== false;
          // The SDK's default catalog can be empty until another session populates it.
          const [usage, models] = await Promise.all([
            includeUsage ? daemon.getUsageInfo().catch(() => null) : Promise.resolve(null),
            daemon
              .getModels({ fetchStrategy: "live" })
              .catch(() => [])
              .then(async (liveModels) =>
                liveModels.length > 0
                  ? liveModels
                  : daemon.getModels({ fetchStrategy: "cache" }).catch(() => []),
              ),
          ]);
          // Without a user id, an identical personal token identifies copies across machines.
          // Organization and dedicated allowances can differ under the same login.
          const token = input.environment.QODER_PERSONAL_ACCESS_TOKEN;
          return {
            models,
            usageInfo: { usage },
            ...(token?.trim() &&
            (usage?.userQuota || usage?.addOnQuota) &&
            !usage.userId?.trim() &&
            !usage.orgResourcePackage &&
            !usage.dedicatedResourcePackages?.length
              ? { personalFingerprint: bytesToHex(sha256(`qoder-personal\0${token}`)).slice(0, 32) }
              : {}),
          };
        } finally {
          signal.removeEventListener("abort", stop);
          await stop();
        }
      },
      catch: () => new QoderControlError({ detail: "Qoder account check failed." }),
    }),
);

export interface QoderAccountReport {
  readonly usageLimits: ServerProviderUsageLimits;
  /** Empty when Qoder sent no catalog. */
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/** A reading is reused this long, so refresh polling cannot stack CLI launches. */
export const QODER_ACCOUNT_TTL_MS = 5 * 60_000;
const QODER_CONTROL_TIMEOUT = "30 seconds";

/**
 * One bounded SDK query per TTL serves both the Credits quota and the catalog's rates.
 * A failed read keeps the last good report; `invalidate` makes the next read probe again.
 */
export const makeQoderAccountReader = Effect.fn("QoderAccount.makeReader")(function* (input: {
  readonly readReport: Effect.Effect<QoderControlReport, QoderControlError>;
  readonly readModelsReport?: Effect.Effect<QoderControlReport, QoderControlError>;
}) {
  const lock = yield* Semaphore.make(1);
  let login: string | undefined;
  let lastGood: QoderAccountReport | undefined;
  let lastGoodModels: ReadonlyArray<ServerProviderModel> = [];
  let lastRead: { readonly atMs: number; readonly report: QoderAccountReport } | undefined;
  let lastModelsRead:
    | { readonly atMs: number; readonly models: ReadonlyArray<ServerProviderModel> }
    | undefined;

  const probe = Effect.fnUntraced(function* (checkedAt: string) {
    const result = yield* input.readReport.pipe(
      Effect.timeoutOption(QODER_CONTROL_TIMEOUT),
      Effect.option,
      Effect.map(Option.flatten),
    );
    if (Option.isNone(result)) {
      return (
        lastGood ?? {
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Qoder CLI could not report the Credits quota.",
          }),
          models: lastGoodModels,
        }
      );
    }
    const models = qoderModelsFromModelInfo(result.value.models, checkedAt);
    if (models.length > 0) lastGoodModels = models;
    const info = readQoderUsageInfo(result.value.usageInfo);
    const report: QoderAccountReport = {
      usageLimits:
        info === undefined
          ? makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: "Qoder CLI reported no Credits quota.",
            })
          : qoderUsageLimits(info, checkedAt, result.value.personalFingerprint),
      models: models.length > 0 ? models : lastGoodModels,
    };
    if (info !== undefined) lastGood = report;
    if (info === undefined && lastGood !== undefined) {
      return { ...lastGood, models: report.models };
    }
    return report;
  });

  // Failures are held for the TTL too, so a broken CLI is not relaunched on every poll.
  const read = lock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (lastRead !== undefined && nowMs - lastRead.atMs < QODER_ACCOUNT_TTL_MS) {
        return lastRead.report;
      }
      const report = yield* probe(DateTime.formatIso(now));
      lastRead = { atMs: nowMs, report };
      lastModelsRead = { atMs: nowMs, models: report.models };
      return report;
    }),
  );

  // Reads only the live model catalog (multipliers, promotions, efforts) without touching quota.
  const readModels = lock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const modelsTtlMs = lastModelsRead?.models.length ? QODER_ACCOUNT_TTL_MS : 15_000;
      if (lastModelsRead !== undefined && nowMs - lastModelsRead.atMs < modelsTtlMs) {
        return lastModelsRead.models;
      }
      const source = input.readModelsReport ?? input.readReport;
      const result = yield* source.pipe(
        Effect.timeoutOption(QODER_CONTROL_TIMEOUT),
        Effect.option,
        Effect.map(Option.flatten),
      );
      const models = Option.isSome(result)
        ? qoderModelsFromModelInfo(result.value.models, DateTime.formatIso(now))
        : [];
      if (models.length > 0) lastGoodModels = models;
      const resolved = models.length > 0 ? models : lastGoodModels;
      lastModelsRead = { atMs: nowMs, models: resolved };
      return resolved;
    }),
  );

  return {
    read,
    readModels,
    setLogin: (next: string | undefined) =>
      lock.withPermits(1)(
        Effect.sync(() => {
          if (login === next && next !== undefined) return false;
          const changed =
            login !== undefined || lastRead !== undefined || lastModelsRead !== undefined;
          login = next;
          lastRead = undefined;
          lastModelsRead = undefined;
          lastGood = undefined;
          lastGoodModels = [];
          return changed;
        }),
      ),
    invalidate: lock.withPermits(1)(
      Effect.sync(() => {
        lastRead = undefined;
        lastModelsRead = undefined;
      }),
    ),
    lastLimits: Effect.sync(() => lastGood?.usageLimits),
    lastModels: Effect.sync(() => lastGoodModels),
  };
});
