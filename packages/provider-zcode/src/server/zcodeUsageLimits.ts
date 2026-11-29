// @effect-diagnostics nodeBuiltinImport:off -- credential encryption, keyring access, and user metadata have no Effect API.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const ORIGIN = "https://zcode.z.ai";
const USAGE_URL = `${ORIGIN}/api/v1/mcp/usage`;
const AVAILABILITY_URL = `${ORIGIN}/api/v1/off-peak/ticket/availability`;
const APP_VERSION = "3.18.2";
const CACHE_TTL_MS = 60_000;
const V1_PREFIX = "enc:v1:";
const V2_OS_PREFIX = "enc:v2:os:";
const KEYRING_SERVICE = "ZCode Credential Encryption";
const ZCODE_USAGE_DRIVER = "zcode" as import("@t3tools/contracts").ProviderDriverKind;

export interface ZCodeCredentialStore {
  readonly [key: string]: Redacted.Redacted;
}

function sha256(value: string | Buffer): Buffer {
  return NodeCrypto.createHash("sha256").update(value).digest();
}

function resolveCredentialSecret(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string {
  const configured = environment.ZCODE_CREDENTIAL_SECRET?.trim();
  if (configured) return configured;
  let username = "unknown";
  try {
    username = NodeOS.userInfo().username;
  } catch {}
  return `zcode-credential-fallback:${platform}:${NodeOS.homedir()}:${username}`;
}

export function decryptZCodeCredentialV1(value: string, secret: string): string {
  if (!value.startsWith(V1_PREFIX)) return value;
  const parts = value.slice(V1_PREFIX.length).split(".");
  if (parts.length !== 3) throw new Error("malformed credential");
  const [ivRaw, tagRaw, cipherRaw] = parts;
  const decipher = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    sha256(secret),
    Buffer.from(ivRaw!, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagRaw!, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(cipherRaw!, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function encryptZCodeCredentialV1(value: string, secret: string): string {
  const iv = Buffer.alloc(12, 7);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", sha256(secret), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${V1_PREFIX}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

function readV2OsKeyringKey(credentialsPath: string): Buffer | undefined {
  try {
    const require = NodeModule.createRequire(import.meta.url);
    const { Entry } = require("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
    const account = sha256(credentialsPath).toString("hex");
    const entry = new Entry(KEYRING_SERVICE, account);
    const password = entry.getPassword();
    if (!password || !/^[A-Za-z0-9_-]{43}$/.test(password)) return undefined;
    const key = Buffer.from(password, "base64url");
    return key.length === 32 ? key : undefined;
  } catch {
    return undefined;
  }
}

function decryptZCodeCredentialV2Os(value: string, key: Buffer): string {
  const rest = value.slice(V2_OS_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon < 0) throw new Error("malformed credential");
  if (rest.slice(0, colon) !== sha256(key).toString("hex").slice(0, 24)) {
    throw new Error("credential key mismatch");
  }
  const parts = rest.slice(colon + 1).split(".");
  if (parts.length !== 3) throw new Error("malformed credential");
  const [ivRaw, tagRaw, cipherRaw] = parts;
  const decipher = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivRaw!, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagRaw!, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(cipherRaw!, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function parseJsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Decode ZCode credential JSON without ever putting a plaintext value in an error or log. */
function zcodeCredentialStoreFromText(
  text: string,
  credentialsPath: string,
  environment: NodeJS.ProcessEnv,
): ZCodeCredentialStore {
  const parsed = parseJsonObject(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const secret = resolveCredentialSecret(environment);
  let v2Key: Buffer | null | undefined;
  const out: Record<string, Redacted.Redacted> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") continue;
    try {
      if (value.startsWith(V2_OS_PREFIX)) {
        if (v2Key === undefined) v2Key = readV2OsKeyringKey(credentialsPath) ?? null;
        if (v2Key === null) continue;
        out[key] = Redacted.make(decryptZCodeCredentialV2Os(value, v2Key));
      } else if (value.startsWith("enc:") && !value.startsWith(V1_PREFIX)) {
        continue;
      } else {
        out[key] = Redacted.make(decryptZCodeCredentialV1(value, secret));
      }
    } catch {
      // One undecryptable entry must not sink the credential store.
    }
  }
  return out;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function configApiKeyFromText(text: string): string | undefined {
  const config = object(parseJsonObject(text));
  const provider = object(config.provider);
  for (const key of ["builtin:zai-start-plan", "builtin:zai-coding-plan"]) {
    const apiKey = object(object(provider[key]).options).apiKey;
    if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
  }
  return undefined;
}

export function zcodeCredentialMaterial(input: {
  readonly store: ZCodeCredentialStore;
  readonly configApiKey?: string | undefined;
}):
  | { readonly jwt: Redacted.Redacted; readonly apiKey: Redacted.Redacted | undefined }
  | undefined {
  const jwt = input.store.zcodejwttoken;
  if (jwt === undefined || Redacted.value(jwt).trim().length === 0) return undefined;
  let apiKey: Redacted.Redacted | undefined;
  for (const [key, value] of Object.entries(input.store)) {
    if (
      key.startsWith("account-provider:coding-plan:account:") &&
      key.endsWith(":api-key") &&
      key.includes(":individual-coding-plan:") &&
      Redacted.value(value).trim().length > 0
    ) {
      apiKey = value;
    }
  }
  if (apiKey === undefined && input.configApiKey !== undefined) {
    apiKey = Redacted.make(input.configApiKey);
  }
  return { jwt, apiKey };
}

const numberValue = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};

export function isoFromZCodeEpoch(value: unknown): string | undefined {
  const n = numberValue(value);
  if (!(n > 0)) return undefined;
  const ms = n > 1e12 ? n : n * 1000;
  const dateTime = DateTime.make(ms);
  return Option.isSome(dateTime) ? DateTime.formatIso(dateTime.value) : undefined;
}

const QuotaResponse = Schema.Struct({
  data: Schema.Struct({
    total_usage: Schema.Struct({ limit: Schema.Unknown, used: Schema.Unknown }),
    next_refresh_at: Schema.optional(Schema.Unknown),
    level: Schema.optional(Schema.Unknown),
  }),
});
const AvailabilityResponse = Schema.Struct({
  data: Schema.Struct({
    can_take_number: Schema.optional(Schema.Unknown),
    next_take_at: Schema.optional(Schema.Unknown),
  }),
});

export function zcodeUsageResponsesToLimits(input: {
  readonly quota: typeof QuotaResponse.Type;
  readonly availability?: typeof AvailabilityResponse.Type | undefined;
  readonly checkedAt: string;
  readonly credentialFingerprint: string;
  readonly nowMs: number;
}): ServerProviderUsageLimits {
  const total = input.quota.data.total_usage;
  const limit = Math.max(0, numberValue(total.limit));
  const used = Math.max(0, numberValue(total.used));
  const usedPercent = clampPercent(
    limit > 0 ? Math.round((used / limit) * 100) : used > 0 ? 100 : 0,
  );
  const resetsAt = isoFromZCodeEpoch(input.quota.data.next_refresh_at);
  const resetDateTime = resetsAt === undefined ? Option.none() : DateTime.make(resetsAt);
  const resetMs = Option.isSome(resetDateTime)
    ? DateTime.toEpochMillis(resetDateTime.value)
    : undefined;
  const sessionLike = resetMs !== undefined && resetMs - input.nowMs <= 6 * 60 * 60 * 1000;
  const level = typeof input.quota.data.level === "string" ? input.quota.data.level : undefined;
  const plan = level?.trim() || "Start Plan";
  const windows: ServerProviderUsageWindow[] = [
    // A saturated window is the most important one to show; it is never filtered out.
    {
      id: "zcode-plan",
      kind: sessionLike ? "session" : "weekly",
      label: plan === "Start Plan" ? "Start Plan" : `ZCode (${plan})`,
      windowDurationMins: sessionLike ? 5 * 60 : 7 * 24 * 60,
      usedPercent,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    },
  ];
  if (input.availability !== undefined) {
    const canTake = input.availability.data.can_take_number === true;
    const nextTakeAt = isoFromZCodeEpoch(input.availability.data.next_take_at);
    windows.push({
      id: "zcode-offpeak",
      kind: "other",
      label: "Idle-time window",
      usedPercent: canTake ? 0 : 100,
      ...(canTake || nextTakeAt === undefined ? {} : { resetsAt: nextTakeAt }),
    });
  }
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    plan,
    usageDriver: ZCODE_USAGE_DRIVER,
    credentialFingerprint: input.credentialFingerprint,
  };
}

export interface ZCodeUsageLimitsReader {
  readonly read: Effect.Effect<ServerProviderUsageLimits>;
  readonly invalidate: Effect.Effect<void>;
}

export const makeZCodeUsageLimitsReader = Effect.fn("makeZCodeUsageLimitsReader")(function* (
  environment: NodeJS.ProcessEnv,
  options?: { readonly home?: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const home = options?.home ?? (yield* HostProcess.HomeDirectory);
  const credentialsPath = path.join(home, ".zcode", "v2", "credentials.json");
  const configPath = path.join(home, ".zcode", "v2", "config.json");
  let cached: { readonly atMs: number; readonly result: ServerProviderUsageLimits } | undefined;

  const readUncached = Effect.fn("ZCodeUsageLimits.readUncached")(function* () {
    const now = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(now);
    const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    const [credentialsText, configText] = yield* Effect.all([
      fs.readFileString(credentialsPath).pipe(Effect.orElseSucceed(() => undefined)),
      fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => undefined)),
    ]);
    if (credentialsText === undefined && configText === undefined) return unsupported;
    const material = zcodeCredentialMaterial({
      store:
        credentialsText === undefined
          ? {}
          : zcodeCredentialStoreFromText(credentialsText, credentialsPath, environment),
      configApiKey: configText === undefined ? undefined : configApiKeyFromText(configText),
    });
    if (material === undefined) return unsupported;
    const fingerprint = sha256(
      `t3-zcode\0${Redacted.value(material.jwt)}\0${material.apiKey ? Redacted.value(material.apiKey) : ""}`,
    ).toString("hex");
    const headers = {
      authorization: `Bearer ${Redacted.value(material.jwt)}`,
      "x-coding-plan-api-key": material.apiKey ? Redacted.value(material.apiKey) : "",
      "x-zcode-app-version": APP_VERSION,
    };
    const fetchJson = <A, I>(url: string, schema: Schema.Codec<A, I>) =>
      client
        .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers)))
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.withTracerEnabled(false),
        );
    const [quota, availability] = yield* Effect.all(
      [
        fetchJson(USAGE_URL, QuotaResponse),
        fetchJson(AVAILABILITY_URL, AvailabilityResponse).pipe(
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.timeout("10 seconds"));
    const result = zcodeUsageResponsesToLimits({
      quota,
      availability,
      checkedAt,
      credentialFingerprint: fingerprint,
      nowMs: DateTime.toEpochMillis(now),
    });
    cached = { atMs: yield* Clock.currentTimeMillis, result };
    return result;
  });

  const probe = readUncached().pipe(
    Effect.catch(() =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        return cached !== undefined
          ? cached.result
          : makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: "ZCode could not read usage.",
            });
      }),
    ),
  );

  const read: Effect.Effect<ServerProviderUsageLimits> = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (cached !== undefined && nowMs - cached.atMs < CACHE_TTL_MS) return cached.result;
    return yield* probe;
  });

  return {
    read,
    invalidate: Effect.sync(() => {
      cached = undefined;
    }),
  } satisfies ZCodeUsageLimitsReader;
});
