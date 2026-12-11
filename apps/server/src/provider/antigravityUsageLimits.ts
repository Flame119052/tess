<<<<<<< HEAD
// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
=======
import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
<<<<<<< HEAD
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
=======
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

<<<<<<< HEAD
const QUOTA_COMMAND_TIMEOUT = "20 seconds";
const MAX_STDOUT_BYTES = 1_048_576;
const MAX_STDERR_BYTES = 65_536;
// `agy` says this when the profile it was pointed at has no login it can read.
const SIGNED_OUT_HINT = /please sign in|not logged in/i;
const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
=======
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

const QuotaBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  description: Schema.optional(Schema.String),
});

const QuotaGroup = Schema.Struct({
  name: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(QuotaBucket)),
});

const QuotaCommandPayload = Schema.Struct({
  status: Schema.optional(Schema.String),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      data: Schema.optional(
        Schema.Struct({
          groups: Schema.optional(Schema.Array(QuotaGroup)),
          buckets: Schema.optional(Schema.Array(QuotaBucket)),
        }),
      ),
    }),
  ),
});

const decodeQuotaPayload = Schema.decodeUnknownOption(QuotaCommandPayload);

class AntigravityQuotaProbeError extends Schema.TaggedError<AntigravityQuotaProbeError>()(
  "AntigravityQuotaProbeError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
<<<<<<< HEAD
=======
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
}

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  // An unstarted window reports the epoch as its reset; that is no reset time at all.
  if (Option.isNone(parsed) || DateTime.toEpochMillis(parsed.value) <= 0) return undefined;
  return DateTime.formatIso(parsed.value);
}

function summaryResetTime(
  bucket: typeof QuotaBucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number | undefined,
): string | undefined {
  if (requestedAt === undefined) return bucket.reset_time;
  const untouched =
    bucket.remaining_fraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.reset_time ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.reset_time;
}

function bucketFamily(bucketId: string, groupName: string | undefined): string {
  const trimmedGroup = groupName?.trim();
  if (bucketId.startsWith("gemini-argon-")) {
    return trimmedGroup && /argon/i.test(trimmedGroup) ? trimmedGroup : "Gemini 4 Argon";
  }
  if (bucketId.startsWith("gemini-carbon-")) {
    return trimmedGroup && /carbon/i.test(trimmedGroup) ? trimmedGroup : "Gemini 4 Carbon";
  }
  if (bucketId.startsWith("gemini-")) {
    return "Gemini";
  }
  if (bucketId.startsWith("3p-")) {
    return "Claude & GPT";
  }
  return trimmedGroup || bucketId;
}

function bucketToWindow(
  bucket: typeof QuotaBucket.Type,
  groupName: string | undefined,
  requestedAt: number | undefined,
): ServerProviderUsageWindow | undefined {
  if (bucket.disabled === true) return undefined;
  if (bucket.remaining_fraction === undefined || !Number.isFinite(bucket.remaining_fraction)) {
    return undefined;
  }
  const weekly = bucket.window === "weekly";
  const session = bucket.window === "5h";
  const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
  const resetsAt = iso(summaryResetTime(bucket, windowDurationMins, requestedAt));
  const clampedRemaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
  const usedPercent = Number(((1 - clampedRemaining) * 100).toFixed(2));
  const family = bucketFamily(bucket.id, groupName);
  const windowLabel = weekly ? "Weekly" : session ? "5-hour" : bucket.name?.trim() || "Quota";
  return {
    id: bucket.id,
    kind: weekly ? "weekly" : session ? "session" : "other",
    label: `${family} · ${windowLabel}`,
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function sameQuotaWindow(
  left: ServerProviderUsageWindow,
  right: ServerProviderUsageWindow,
): boolean {
  return (
    left.kind === right.kind &&
    left.usedPercent === right.usedPercent &&
    left.resetsAt === right.resetsAt &&
    left.windowDurationMins === right.windowDurationMins
  );
}

function isClaudeOrGptModelBucket(id: string): boolean {
  return id.startsWith("claude-") || id.startsWith("gpt-");
}

export function antigravityQuotaWindows(
  payload: unknown,
  requestedAt?: number,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const decoded = Option.getOrUndefined(decodeQuotaPayload(payload));
  if (decoded === undefined) return undefined;
  if (decoded.status !== undefined && decoded.status.toUpperCase() !== "SUCCESS") {
    return undefined;
  }
  const data = decoded.command?.data;
  if (data === undefined) return undefined;
  const groups = data.groups?.some((group) => (group.buckets?.length ?? 0) > 0)
    ? data.groups
    : data.buckets
      ? [{ name: undefined, buckets: data.buckets }]
      : [];
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const window = bucketToWindow(bucket, group.name, requestedAt);
      if (window && !windows.has(window.id)) {
        windows.set(window.id, window);
      }
    }
  }
  const all = [...windows.values()];
  return all.filter(
    (window) =>
      !isClaudeOrGptModelBucket(window.id) ||
      !all.some(
        (groupWindow) => groupWindow.id.startsWith("3p-") && sameQuotaWindow(groupWindow, window),
      ),
  );
}

export function parseAntigravityQuotaCommandOutput(
  stdout: string,
  requestedAt?: number,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const parseCandidate = (candidate: string) => {
    try {
      return antigravityQuotaWindows(JSON.parse(candidate), requestedAt);
    } catch {
      return undefined;
    }
  };
  const direct = parseCandidate(trimmed);
  if (direct !== undefined) return direct;
  const lastBrace = trimmed.lastIndexOf("}");
  if (lastBrace === -1) return undefined;
  let searchFrom = 0;
  for (let attempts = 0; attempts < 20; attempts += 1) {
    const start = trimmed.indexOf("{", searchFrom);
    if (start === -1 || start >= lastBrace) break;
    const parsed = parseCandidate(trimmed.slice(start, lastBrace + 1));
    if (parsed !== undefined) return parsed;
    searchFrom = start + 1;
  }
  return undefined;
}

function buildQuotaProbeEnvironment(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly scopedHome: string | undefined;
  readonly userHome: string | undefined;
  readonly runTemp: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv)) {
    const upper = key.toUpperCase();
    if (REMOVED_ENV_KEYS.has(upper)) continue;
    if (upper === "TMPDIR" || upper === "TEMP" || upper === "TMP") continue;
    if (input.scopedHome !== undefined && (upper === "HOME" || upper === "USERPROFILE")) continue;
    if (input.authMethod === "oauth-personal" && upper === "SSH_CONNECTION") continue;
    env[key] = value;
  }
  if (input.scopedHome !== undefined) {
    env.HOME = input.scopedHome;
    if (input.platform === "win32") {
      env.USERPROFILE = input.scopedHome;
    }
  } else if (input.userHome !== undefined) {
    if (!env.HOME) env.HOME = input.userHome;
    if (input.platform === "win32" && !env.USERPROFILE) env.USERPROFILE = input.userHome;
  }
  if (input.authMethod === "oauth-personal") {
    env.SSH_CONNECTION = input.baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (input.platform === "win32") {
    env.TEMP = input.runTemp;
    env.TMP = input.runTemp;
  } else {
    env.TMPDIR = input.runTemp;
  }
  return env;
}

/** Decode the macOS keyring item written by agy's Go keyring library, without retaining wrappers. */
export function antigravityKeychainTokenFileContents(item: string): string | undefined {
  const text = item.startsWith("go-keyring-base64:")
    ? Buffer.from(item.slice("go-keyring-base64:".length), "base64").toString("utf8")
    : item;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const token = (parsed as { readonly token?: unknown }).token;
    if (typeof token !== "object" || token === null || Array.isArray(token)) return undefined;
    const accessToken = (token as { readonly access_token?: unknown }).access_token;
    return typeof accessToken === "string" && accessToken.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export interface AntigravityUsageProbeInput {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly resolveExecutable: Effect.Effect<
    { readonly executablePath: string },
    unknown,
    Scope.Scope
  >;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly userHome?: string;
  readonly tempDirectory?: string;
  readonly timeout?: Duration.Input;
  readonly readKeychainTokenFile?: Effect.Effect<string | undefined>;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (
  input: AntigravityUsageProbeInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const resolvedProfileDir = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(resolvedProfileDir, "antigravity-acp");
  const cliTokenPath = path.join(acpDirectory, "antigravity-oauth-token");
  const acpTokenPath = path.join(acpDirectory, "acp_token.json");
  const readOptionalFile = (filePath: string) =>
    fs.readFileString(filePath).pipe(Effect.orElseSucceed((): string | undefined => undefined));

<<<<<<< HEAD
  const readMacKeychainTokenFile = Effect.fnUntraced(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        "/usr/bin/security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
        { extendEnv: false },
      ),
=======
  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasToken = yield* fs.exists(tokenPath);
    if (!hasToken) {
      yield* fs.remove(usageTokenPath, { force: true });
      // Personal sign-ins only: for Gemini Enterprise, agy reports buckets that ignore the shared quota pool.
      if (input.authMethod !== "oauth-personal") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    if (hasToken) {
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.copyFile(tokenPath, usageTokenPath);
      yield* fs.chmod(usageTokenPath, 0o600);
    }
    // No token file means the CLI keeps the sign-in itself (the 1.5 CLI prefers an unlocked macOS
    // Keychain), so it reads from the real home. A signed-out CLI answers "Please sign in".
    const env = antigravityUsageEnvironment(
      input.environment,
      hasToken ? usageHome : undefined,
      caBundlePath,
    );
    const resolved = yield* resolveSpawnCommand(executable.executablePath, ["usage", "--json"], {
      env,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
    );
    const [stdout, , exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 65_536 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
<<<<<<< HEAD
    if (Number(exitCode) !== 0) return undefined;
    return antigravityKeychainTokenFileContents(stdout.text.trim());
=======
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    if (/please sign in/i.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
  });

  const read: Effect.Effect<ServerProviderUsageLimits> = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const [cliTokenContent, acpTokenContent] = yield* Effect.all([
      readOptionalFile(cliTokenPath),
      readOptionalFile(acpTokenPath),
    ]);
    const keychainTokenContent =
      input.authMethod === "oauth-personal" &&
      cliTokenContent === undefined &&
      acpTokenContent === undefined &&
      platform === "darwin"
        ? yield* (
            input.readKeychainTokenFile ??
            Effect.scoped(readMacKeychainTokenFile()).pipe(
              Effect.orElseSucceed((): string | undefined => undefined),
            )
          )
        : undefined;
    const hasProfileToken =
      cliTokenContent !== undefined ||
      acpTokenContent !== undefined ||
      keychainTokenContent !== undefined;
    if (input.authMethod === "oauth-personal" && !hasProfileToken) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });
    }
    const credentialFingerprint = yield* sha256(
      `antigravity-quota\0${input.authMethod}\0${resolvedProfileDir}\0${cliTokenContent ?? keychainTokenContent ?? ""}\0${acpTokenContent ?? ""}`,
    );

    const runCliProbe = Effect.scoped(
      Effect.gen(function* () {
        const executable = yield* input.resolveExecutable.pipe(
          Effect.mapError(
            (cause) =>
              new AntigravityQuotaProbeError({
                detail: "Could not resolve Antigravity executable for quota probe.",
                cause,
              }),
          ),
        );
        if (input.tempDirectory) {
          yield* fs
            .makeDirectory(input.tempDirectory, { recursive: true, mode: 0o700 })
            .pipe(Effect.ignore);
        }
        const scopedRoot = yield* Effect.acquireRelease(
          fs.makeTempDirectory({
            ...(input.tempDirectory ? { directory: input.tempDirectory } : {}),
            prefix: "t3-agy-quota-",
          }),
          (dir) =>
            fs
              .remove(dir, { recursive: true, force: true })
              .pipe(
                Effect.catch(() =>
                  Effect.logWarning("Could not remove Antigravity quota temp directory."),
                ),
              ),
        );
        const runTemp = path.join(scopedRoot, "tmp");
        yield* fs.makeDirectory(runTemp, { recursive: true, mode: 0o700 });
        let scopedHome: string | undefined;
        if (hasProfileToken) {
          scopedHome = path.join(scopedRoot, "home");
          const geminiDir = path.join(scopedHome, ".gemini");
          yield* fs.makeDirectory(geminiDir, { recursive: true, mode: 0o700 });
          const linkPath = path.join(geminiDir, "antigravity-cli");
          if (cliTokenContent !== undefined || acpTokenContent !== undefined) {
            yield* Effect.tryPromise({
              try: () =>
                NodeFSP.symlink(acpDirectory, linkPath, platform === "win32" ? "junction" : "dir"),
              catch: (cause) =>
                new AntigravityQuotaProbeError({
                  detail: "Could not link Antigravity profile for quota probe.",
                  cause,
                }),
            });
          } else if (keychainTokenContent !== undefined) {
            yield* fs.makeDirectory(linkPath, { recursive: true, mode: 0o700 });
            yield* fs.writeFileString(
              path.join(linkPath, "antigravity-oauth-token"),
              keychainTokenContent,
              { mode: 0o600 },
            );
          }
        }
        const env = buildQuotaProbeEnvironment({
          baseEnv: input.baseEnv ?? process.env,
          platform,
          authMethod: input.authMethod,
          scopedHome,
          userHome: input.userHome,
          runTemp,
        });
        const requestedAt = yield* Clock.currentTimeMillis;
        const runQuota = Effect.fn("Antigravity.runQuota")(function* (args: ReadonlyArray<string>) {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable.executablePath, args, {
              cwd: runTemp,
              env,
              extendEnv: false,
              shell: false,
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_STDOUT_BYTES }),
              collectUint8StreamText({ stream: child.stderr, maxBytes: MAX_STDERR_BYTES }),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          if (Number(exitCode) !== 0 || stdout.truncated) {
            return { signedOut: SIGNED_OUT_HINT.test(stderr.text) };
          }
          return { windows: parseAntigravityQuotaCommandOutput(stdout.text, requestedAt) };
        });
        // The subcommand reads the quota directly; a prompt turn would spend it.
        const usage = Option.getOrUndefined(yield* Effect.option(runQuota(["usage", "--json"])));
        const quota =
          usage?.windows !== undefined
            ? undefined
            : // A CLI too old to know the subcommand answers only the slash command.
              Option.getOrUndefined(
                yield* Effect.option(runQuota(["-p", "/quota", "--output-format", "json"])),
              );
        const windows = usage?.windows ?? quota?.windows;
        if (windows === undefined || windows.length === 0) {
          // The CLI keeps its login in the OS keychain, which the scoped profile
          // cannot read, so there is no quota source here to report a failure about.
          if (usage?.signedOut === true || quota?.signedOut === true) {
            return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
          }
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Antigravity did not return usable quota information.",
          });
        }
        return makeUsageLimits({ checkedAt, windows });
      }),
    );

    const limits = yield* runCliProbe.pipe(
      Effect.timeout(input.timeout ?? QUOTA_COMMAND_TIMEOUT),
      Effect.catch(() =>
        Effect.gen(function* () {
          return makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            reason: "probeFailed",
            message: "Could not read Antigravity limits. Refresh provider status to retry.",
          });
        }),
      ),
    );
    return { ...limits, credentialFingerprint };
  }).pipe(Effect.provideService(Digest.Digest, crypto));

  return {
    probe: read,
    clear: Effect.void,
  };
});
