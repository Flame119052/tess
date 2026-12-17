import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

import {
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  DEVIN_API_KEY_ENV,
  DEVIN_ORIGIN,
  devinDataDirectory,
  devinHome,
  listDevinPoolAccountFiles,
  readDevinPoolAccounts,
  readDevinSavedLogin,
} from "./credentials.ts";

const STATUS_URL = `${DEVIN_ORIGIN}/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
const CLIENT_VERSION = "3000.12.43";
const DRIVER = ProviderDriverKind.make("devin");
/** Repeated provider refreshes reuse a reading this fresh; a usage refresh invalidates it. */
const CACHE_TTL_MS = 60_000;
/** A JSON array of absolute account-file paths; when set, it is the whole pool. */
export const DEVIN_POOL_ACCOUNTS_ENV = "T3_DEVIN_USAGE_POOL_ACCOUNTS";
const decodeAccountPaths = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

// Every quota field stays Unknown: one odd value must not drop the whole reading.
const Status = Schema.Struct({
  userStatus: Schema.Struct({
    userId: Schema.optional(Schema.Unknown),
    user_id: Schema.optional(Schema.Unknown),
    teamId: Schema.optional(Schema.Unknown),
    team_id: Schema.optional(Schema.Unknown),
    planStatus: Schema.Struct({
      dailyQuotaRemainingPercent: Schema.optional(Schema.Unknown),
      dailyQuotaResetAtUnix: Schema.optional(Schema.Unknown),
      weeklyQuotaRemainingPercent: Schema.optional(Schema.Unknown),
      weeklyQuotaResetAtUnix: Schema.optional(Schema.Unknown),
      planInfo: Schema.optional(Schema.Unknown),
    }),
  }),
  planInfo: Schema.optional(Schema.Unknown),
});
type PlanStatus = typeof Status.Type.userStatus.planStatus;
type UserStatus = typeof Status.Type.userStatus;

interface Credential {
  readonly id: string;
  readonly label: string;
  readonly key: Redacted.Redacted<string>;
  readonly fingerprint: string;
  readonly plan: string | undefined;
}

const digest = (value: string) => bytesToHex(sha256(new TextEncoder().encode(value)));
const stablePoolAccountId = (key: Redacted.Redacted<string>) =>
  digest(`devin-usage-account:${digest(Redacted.value(key))}`).slice(0, 16);
const credential = (key: Redacted.Redacted<string>, label: string, plan?: string): Credential => ({
  id: stablePoolAccountId(key),
  label,
  key,
  fingerprint: digest(Redacted.value(key)),
  plan,
});

const DIRECT_LABEL = "Devin";

function identifier(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return undefined;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function planOrgId(planInfo: unknown): string | undefined {
  return (
    identifier(field(planInfo, "orgId")) ??
    identifier(field(planInfo, "primaryOrgId")) ??
    identifier(field(planInfo, "org_id")) ??
    identifier(field(planInfo, "primary_org_id"))
  );
}

/** Hash only Devin's verified account and workspace ids; raw ids and emails never leave here. */
function verifiedAccountId(userStatus: UserStatus, responsePlanInfo: unknown): string | undefined {
  const userId = identifier(userStatus.userId) ?? identifier(userStatus.user_id);
  if (!userId) return undefined;
  const teamId = identifier(userStatus.teamId) ?? identifier(userStatus.team_id);
  const orgId = planOrgId(userStatus.planStatus.planInfo) ?? planOrgId(responsePlanInfo);
  return digest(
    `devin-usage-account:v1:${JSON.stringify([userId, teamId ?? null, orgId ?? null])}`,
  ).slice(0, 32);
}

/** A number, or a numeric string; `""`, `null`, booleans and the rest are not reported values. */
function numeric(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resetAt(value: unknown): string | undefined {
  const seconds = numeric(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  return Option.getOrUndefined(Option.map(DateTime.make(seconds * 1000), DateTime.formatIso));
}

/**
 * Devin stops reporting a quota's remaining percent once it is used up (the weekly one moves
 * the account onto overage, whatever its balance), but keeps the reset time. A missing percent
 * with a reset still ahead is therefore 0% remaining; without one there is no reading.
 */
function remainingQuota(percent: unknown, reset: unknown, nowMs: number) {
  const resetsAt = resetAt(reset);
  const reported = numeric(percent);
  if (reported !== undefined) return { remaining: clampPercent(reported), resetsAt };
  if (resetsAt !== undefined && Date.parse(resetsAt) > nowMs) return { remaining: 0, resetsAt };
  return undefined;
}

export function devinQuotaWindows(
  status: PlanStatus,
  account: { readonly id: string; readonly label: string | undefined },
  nowMs: number,
  checkedAt: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  const rows = [
    {
      id: "daily",
      label: "Daily",
      kind: "session",
      quota: remainingQuota(status.dailyQuotaRemainingPercent, status.dailyQuotaResetAtUnix, nowMs),
      windowDurationMins: 1440,
    },
    {
      id: "weekly",
      label: "Weekly",
      kind: "weekly",
      quota: remainingQuota(
        status.weeklyQuotaRemainingPercent,
        status.weeklyQuotaResetAtUnix,
        nowMs,
      ),
      windowDurationMins: 10080,
    },
  ] as const;
  return rows.flatMap(({ id, label, kind, quota, windowDurationMins }) =>
    quota === undefined
      ? []
      : [
          {
            id: `devin-${account.id}-${id}`,
            label,
            kind,
            usedPercent: clampPercent(100 - quota.remaining),
            ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}),
            windowDurationMins,
            checkedAt,
          } satisfies ServerProviderUsageWindow,
        ],
  );
}

function planName(planInfo: unknown): string | undefined {
  if (typeof planInfo !== "object" || planInfo === null || !("planName" in planInfo)) return;
  return typeof planInfo.planName === "string" ? planInfo.planName.trim() || undefined : undefined;
}

export interface DevinUsageLimitsReader {
  readonly read: Effect.Effect<ServerProviderUsageLimits>;
  /** Drops the cached reading so the next `read` probes every account. */
  readonly invalidate: Effect.Effect<void>;
}

export const makeDevinUsageLimitsReader = Effect.fn("makeDevinUsageLimitsReader")(function* (
  environment: NodeJS.ProcessEnv,
  options?: { readonly accountsDirectory?: string },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const home = devinHome(environment, yield* HostProcess.HomeDirectory);
  const accountsDirectory = options?.accountsDirectory;
  const poolConfig = environment[DEVIN_POOL_ACCOUNTS_ENV];

  /** Undefined when the saved login could not be read and nothing else signs in. */
  const readCredentials = Effect.fn("DevinUsageLimits.readCredentials")(
    function* () {
      const files =
        poolConfig === undefined
          ? accountsDirectory
            ? yield* listDevinPoolAccountFiles(accountsDirectory)
            : []
          : Option.match(decodeAccountPaths(poolConfig), {
              onNone: () => [],
              onSome: (paths) => [...new Set(paths.filter(path.isAbsolute).map(path.normalize))],
            }).sort();
      const pool = yield* readDevinPoolAccounts(files);
      if (pool.length > 0 || poolConfig !== undefined) {
        const unique = new Map<string, Credential>();
        const labels = new Set<string>();
        for (const [index, account] of pool.entries()) {
          const named = account.firstName && !labels.has(account.firstName) && account.firstName;
          const label = named || `Devin ${index + 1}`;
          const entry = credential(account.key, label, account.plan);
          if (unique.has(entry.fingerprint)) continue;
          labels.add(label);
          unique.set(entry.fingerprint, entry);
        }
        return [...unique.values()];
      }
      if (environment.DEVIN_API_SERVER_URL && environment.DEVIN_API_SERVER_URL !== DEVIN_ORIGIN) {
        return [];
      }
      const envKey = environment[DEVIN_API_KEY_ENV]?.trim();
      if (envKey) {
        const key = Redacted.make(envKey);
        return [credential(key, DIRECT_LABEL)];
      }
      const saved = yield* readDevinSavedLogin(devinDataDirectory(environment, home, path));
      if (saved._tag === "unreadable") return undefined;
      return saved._tag === "read" && saved.apiServerUrl === DEVIN_ORIGIN && saved.key
        ? [credential(saved.key, DIRECT_LABEL)]
        : [];
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  const probe = Effect.fnUntraced(
    function* (account: Credential) {
      const response = yield* http.execute(
        HttpClientRequest.post(STATUS_URL).pipe(
          HttpClientRequest.setHeaders({
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
          }),
          HttpClientRequest.bodyJsonUnsafe({
            metadata: {
              apiKey: Redacted.value(account.key),
              ideName: "devin",
              ideVersion: CLIENT_VERSION,
              extensionVersion: CLIENT_VERSION,
              locale: "en",
              disableTelemetry: true,
            },
          }),
        ),
      );
      const ok = yield* HttpClientResponse.filterStatusOk(response);
      const decoded = yield* HttpClientResponse.schemaBodyJson(Status)(ok);
      return {
        planStatus: decoded.userStatus.planStatus,
        plan: planName(decoded.userStatus.planStatus.planInfo) ?? planName(decoded.planInfo),
        identity: verifiedAccountId(decoded.userStatus, decoded.planInfo),
      };
    },
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    // The request carries the key in its body; no span or error leaves this probe.
    Effect.withTracerEnabled(false),
    Effect.timeout("8 seconds"),
    Effect.option,
  );

  interface Reading {
    readonly id: string;
    readonly verified: boolean;
    readonly fingerprint: string;
    readonly label: string;
    readonly checkedAt: string;
    readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
    readonly plan: string | undefined;
  }
  const lock = yield* Semaphore.make(1);
  let previous = new Map<string, Reading>();
  let accountSet: string | undefined;
  let cached: { readonly atMs: number; readonly result: ServerProviderUsageLimits } | undefined;

  const uniqueReadings = (readings: ReadonlyArray<Reading>): ReadonlyArray<Reading> => {
    const byId = new Map<string, Reading>();
    for (const reading of readings) {
      const existing = byId.get(reading.id);
      if (
        existing === undefined ||
        (reading.verified && !existing.verified) ||
        (reading.verified === existing.verified &&
          Date.parse(reading.checkedAt) > Date.parse(existing.checkedAt))
      ) {
        byId.set(reading.id, reading);
      }
    }
    return [...byId.values()];
  };
  const reportFingerprint = (
    readings: ReadonlyArray<Reading>,
    accounts: ReadonlyArray<Credential> | undefined,
  ): string => {
    if (readings.length === 1) return readings[0]!.id;
    if (readings.length > 1 && readings.every((reading) => reading.verified)) {
      return digest(
        `devin-usage:${readings
          .map((reading) => reading.id)
          .sort()
          .join(",")}`,
      ).slice(0, 32);
    }
    if (readings.length > 1) {
      return digest(
        `devin-usage:${readings
          .map((reading) => `${reading.id}:${reading.fingerprint}`)
          .sort()
          .join(",")}`,
      ).slice(0, 32);
    }
    const tokens = accounts?.map((account) => `${account.id}:${account.fingerprint}`).sort();
    return digest(`devin-usage:${tokens?.join(",") ?? ""}`).slice(0, 32);
  };

  const read = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const checkedAt = DateTime.formatIso(now);
    const unavailable = (
      reason: "unsupported" | "probeFailed",
      message: string,
      accounts?: ReadonlyArray<Credential>,
    ) => ({
      ...makeUnavailableUsageLimits({ checkedAt, reason, message }),
      usageDriver: DRIVER,
      credentialFingerprint: reportFingerprint([], accounts),
    });
    const publish = (
      probed: boolean,
      accounts: ReadonlyArray<Credential> | undefined,
    ): ServerProviderUsageLimits => {
      const readings = uniqueReadings([...previous.values()]);
      const windows = readings.flatMap((entry) => entry.windows);
      const pooledAccounts = readings.map((entry) => ({
        id: entry.id,
        label: entry.label,
        checkedAt: entry.checkedAt,
        windowIds: entry.windows.map((window) => window.id),
      }));
      const plans = new Set(readings.flatMap((entry) => (entry.plan ? [entry.plan] : [])));
      const base =
        windows.length > 0
          ? makeUsageLimits({
              checkedAt: windows
                .map((window) => window.checkedAt ?? checkedAt)
                .sort()
                .at(-1)!,
              windows,
            })
          : probed
            ? unavailable(
                "unsupported",
                "Devin reported no usage limits for this account.",
                accounts,
              )
            : unavailable("probeFailed", "Devin could not read usage limits.", accounts);
      return {
        ...base,
        usageDriver: DRIVER,
        credentialFingerprint: reportFingerprint(readings, accounts),
        ...(windows.length > 0 ? { pooledAccounts } : {}),
        // Pooled accounts on different plans have no single plan to show.
        ...(plans.size === 1 ? { plan: [...plans][0]! } : {}),
      };
    };

    const accounts = yield* readCredentials();
    if (accounts === undefined) {
      return previous.size > 0
        ? publish(false, undefined)
        : unavailable("probeFailed", "Devin could not read its account credentials.");
    }
    const nextAccountSet = accounts
      .map((account) => `${account.id}:${account.fingerprint}`)
      .sort()
      .join(",");
    if (nextAccountSet !== accountSet) {
      accountSet = nextAccountSet;
      cached = undefined;
    }
    if (cached !== undefined && nowMs - cached.atMs < CACHE_TTL_MS) return cached.result;
    if (accounts.length === 0) {
      previous = new Map();
      return unavailable("unsupported", "Sign in to Devin CLI to see usage limits.", accounts);
    }

    const results = yield* Effect.forEach(
      accounts,
      (account) => Effect.map(probe(account), (status) => [account, status] as const),
      { concurrency: 4 },
    );
    const next = new Map<string, Reading>();
    for (const [account, status] of results) {
      const last = previous.get(account.id);
      if (Option.isSome(status)) {
        const identity = status.value.identity ?? account.id;
        next.set(account.id, {
          id: identity,
          verified: status.value.identity !== undefined,
          fingerprint: account.fingerprint,
          label: account.label,
          checkedAt,
          windows: devinQuotaWindows(
            status.value.planStatus,
            { id: identity, label: account.label },
            nowMs,
            checkedAt,
          ),
          plan: status.value.plan ?? account.plan,
        });
      } else if (last?.fingerprint === account.fingerprint) {
        // A failed probe keeps this account's last good reading, with its own checkedAt.
        next.set(account.id, last);
      }
    }
    previous = next;
    const result = publish(
      results.some(([, status]) => Option.isSome(status)),
      accounts,
    );
    // Only a full reading is cached, so a failed account is probed again on the next read.
    cached = results.every(([, status]) => Option.isSome(status))
      ? { atMs: nowMs, result }
      : undefined;
    return result;
  }).pipe(lock.withPermit);

  return {
    read,
    invalidate: lock.withPermit(
      Effect.sync(() => {
        cached = undefined;
      }),
    ),
  } satisfies DevinUsageLimitsReader;
});
