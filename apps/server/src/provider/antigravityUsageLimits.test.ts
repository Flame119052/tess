import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, live } from "@effect/vitest";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  antigravityKeychainTokenFileContents,
  antigravityQuotaWindows,
  makeAntigravityUsageProbe,
  parseAntigravityQuotaCommandOutput,
} from "./antigravityUsageLimits.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const hostPath = process.env.PATH;

const LIVE_QUOTA_PAYLOAD = {
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-03T10:00:11Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-01T12:49:09Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
};

<<<<<<< HEAD
// `agy usage --json` on Krish's iMac, captured verbatim: buckets carry a remaining
// fraction and the untouched 5-hour bucket reports the epoch as its reset.
const REAL_AGY_USAGE_JSON = `{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t4%\\t2026-12-09T09:10:18Z\\nGemini Models\\tFive Hour Limit Remaining\\t55%\\t2026-12-05T07:32:09Z\\nClaude and GPT models\\tWeekly Limit Remaining\\t9%\\t2026-12-09T10:52:06Z\\nClaude and GPT models\\tFive Hour Limit Remaining\\t100%\\t1970-01-01T00:00:00Z\\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 4 days, 3 hours.","window":"weekly","remaining_fraction":0.043874699622392654,"reset_time":"2026-12-09T09:10:18Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","description":"You have used some of your 5-hour limit, it will fully refresh in 1 hour, 23 minutes.","window":"5h","remaining_fraction":0.5473629236221313,"reset_time":"2026-12-05T07:32:09Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 4 days, 4 hours.","window":"weekly","remaining_fraction":0.0932215005159378,"reset_time":"2026-12-09T10:52:06Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}`;
=======
const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

describe("antigravityQuotaWindows", () => {
  it("parses the live agy /quota payload, emits 0% remaining as 100% used, and skips disabled buckets", () => {
    const windows = antigravityQuotaWindows(LIVE_QUOTA_PAYLOAD);
    expect(windows).toEqual([
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 100,
        resetsAt: "2026-12-03T10:00:11.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 100,
        resetsAt: "2026-12-01T12:49:09.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
    ]);
  });

  it("reads the real `agy usage --json` answer from this Mac", () => {
    const windows = parseAntigravityQuotaCommandOutput(REAL_AGY_USAGE_JSON);
    expect(windows).toEqual([
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 95.61,
        resetsAt: "2026-12-09T09:10:18.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5-hour",
        usedPercent: 45.26,
        resetsAt: "2026-12-05T07:32:09.000Z",
        windowDurationMins: 5 * 60,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 90.68,
        resetsAt: "2026-12-09T10:52:06.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT · 5-hour",
        usedPercent: 0,
        windowDurationMins: 5 * 60,
      },
    ]);
  });

  it("drops a model bucket that exactly repeats its Claude & GPT window", () => {
    const windows = antigravityQuotaWindows({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: "2026-12-01T14:30:00Z",
                },
                {
                  id: "claude-sonnet-5-5",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: "2026-12-01T14:30:00Z",
                },
                {
                  id: "gpt-6",
                  window: "5h",
                  remaining_fraction: 0.5,
                  reset_time: "2026-12-01T14:30:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    expect(windows).toEqual([
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT · 5-hour",
        usedPercent: 100,
        resetsAt: "2026-12-01T14:30:00.000Z",
        windowDurationMins: 5 * 60,
      },
      {
        id: "gpt-6",
        kind: "session",
        label: "Claude and GPT models · 5-hour",
        usedPercent: 50,
        resetsAt: "2026-12-01T14:30:00.000Z",
        windowDurationMins: 5 * 60,
      },
    ]);
  });

  it("separates Argon, Carbon, Gemini, Claude & GPT, and custom buckets cleanly", () => {
    const requestedAt = Date.parse("2026-12-01T10:00:00.000Z");
    const windows = antigravityQuotaWindows(
      {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini 4 Argon",
                buckets: [
                  {
                    id: "gemini-argon-weekly",
                    window: "weekly",
                    remaining_fraction: 0.25,
                    reset_time: "2026-12-08T10:00:00Z",
                  },
                ],
              },
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-carbon-5h",
                    window: "5h",
                    remaining_fraction: 0.7,
                    reset_time: "2026-12-01T15:00:00Z",
                  },
                  {
                    id: "gemini-5h",
                    window: "5h",
                    remaining_fraction: 1,
                    // Untouched full rolling 5h window: reset_time should be omitted.
                    reset_time: "2026-12-01T15:00:00Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    window: "5h",
                    remaining_fraction: 0.6,
                    reset_time: "2026-12-01T14:30:00Z",
                  },
                ],
              },
              {
                name: "Experimental Pool",
                buckets: [
                  {
                    id: "exp-daily",
                    name: "Daily Limit",
                    window: "daily",
                    remaining_fraction: 0.5,
                    reset_time: "2026-12-02T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      },
      requestedAt,
    );
<<<<<<< HEAD
    expect(windows).toEqual([
      {
        id: "gemini-argon-weekly",
        kind: "weekly",
        label: "Gemini 4 Argon · Weekly",
        usedPercent: 75,
        resetsAt: "2026-12-08T10:00:00.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      {
        id: "gemini-carbon-5h",
        kind: "session",
        label: "Gemini 4 Carbon · 5-hour",
        usedPercent: 30,
        resetsAt: "2026-12-01T15:00:00.000Z",
        windowDurationMins: 5 * 60,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5-hour",
        usedPercent: 0,
        windowDurationMins: 5 * 60,
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT · 5-hour",
        usedPercent: 40,
        resetsAt: "2026-12-01T14:30:00.000Z",
        windowDurationMins: 5 * 60,
      },
      {
        id: "exp-daily",
        kind: "other",
        label: "Experimental Pool · Daily Limit",
        usedPercent: 50,
        resetsAt: "2026-12-02T00:00:00.000Z",
      },
    ]);
  });

  it("extracts JSON even when agy prints leading diagnostic lines and rejects non-SUCCESS status", () => {
    const withLogs = `Notice: checking quota {info}\n${JSON.stringify(LIVE_QUOTA_PAYLOAD)}\n`;
    expect(parseAntigravityQuotaCommandOutput(withLogs)).toHaveLength(2);
    expect(
      parseAntigravityQuotaCommandOutput(
        JSON.stringify({ ...LIVE_QUOTA_PAYLOAD, status: "ERROR" }),
      ),
    ).toBeUndefined();
    expect(parseAntigravityQuotaCommandOutput("not json")).toBeUndefined();
  });

  it("shows no reset time for an unstarted window that reports the epoch as its reset", () => {
    const windows = antigravityQuotaWindows({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(windows).toEqual([
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT · 5-hour",
        usedPercent: 0,
        windowDurationMins: 5 * 60,
      },
    ]);
=======
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5
  });
});

it("decodes the go-keyring item without exposing or accepting malformed credentials", () => {
  const tokenFile = JSON.stringify({
    token: { access_token: "secret-access-token", refresh_token: "secret-refresh-token" },
    auth_method: "personal",
  });
  const item = `go-keyring-base64:${Buffer.from(tokenFile, "utf8").toString("base64")}`;
  expect(antigravityKeychainTokenFileContents(item)).toBe(tokenFile);
  expect(antigravityKeychainTokenFileContents("go-keyring-base64:not-json")).toBeUndefined();
  expect(antigravityKeychainTokenFileContents('{"token":{}}')).toBeUndefined();
});

it.layer(layerTest)("makeAntigravityUsageProbe", (it) => {
  it.effect.skipIf(windowsHost)(
    "uses the macOS keychain login as a temporary file for the profile-scoped CLI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-keychain-" });
        const profileDirectory = path.join(root, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
<<<<<<< HEAD
        const tokenFile = JSON.stringify({
          token: { access_token: "secret-keychain-token", token_type: "Bearer" },
          auth_method: "personal",
        });
        const scriptPath = path.join(root, "mock-agy.sh");
        yield* fs.writeFileString(
          scriptPath,
          [
            "#!/bin/sh",
            'if [ ! -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ]; then',
            '  echo "Please sign in to view account usage." >&2',
            "  exit 1",
            "fi",
            `printf '%s\n' ${shellQuote(JSON.stringify(LIVE_QUOTA_PAYLOAD))}`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const result = yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            resolveExecutable: Effect.succeed({ executablePath: scriptPath }),
            baseEnv: { PATH: hostPath },
            readKeychainTokenFile: Effect.succeed(tokenFile),
          });
          return yield* usage.probe;
        }).pipe(Effect.provideService(HostProcess.Platform, "darwin"));

        expect(result.unavailable).toBeUndefined();
        expect(result.windows.map((window) => window.id)).toEqual(["3p-weekly", "gemini-weekly"]);
        expect(JSON.stringify(result)).not.toContain("secret-keychain-token");
      }),
  );

  it.effect(
    "returns unsupported without spawning for API key, Agent Platform, or signed-out personal OAuth",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-quota-unauth-",
        });
        let resolved = 0;
        const resolveExecutable = Effect.sync(() => {
          resolved += 1;
          return { executablePath: "/should-not-run" };
        });
        for (const authMethod of ["gemini-api-key", "agent-platform"] as const) {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod,
            resolveExecutable,
          });
          const limits = yield* usage.probe;
          expect(limits.windows).toEqual([]);
          expect(limits.unavailable).toEqual({ reason: "unsupported" });
        }
        const personal = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          resolveExecutable,
          readKeychainTokenFile: Effect.undefined,
        });
        const signedOutLimits = yield* personal.probe;
        expect(signedOutLimits.windows).toEqual([]);
        expect(signedOutLimits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
        expect(resolved).toBe(0);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "spawns agy usage --json with a scoped linked HOME, cleans it up, and fingerprints account switches safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-quota-live-" });
        const profileDirectory = path.join(root, "profile");
        const acpDir = path.join(profileDirectory, "antigravity-acp");
        const runtimeTemp = path.join(root, "runtime-temp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        const tokenPath = path.join(acpDir, "antigravity-oauth-token");
        const rawSecretToken = "secret-oauth-token-account-a";
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({ token: { access_token: rawSecretToken } }),
        );

        const scriptPath = path.join(root, "mock-agy.sh");
        const observedLinkTargetFile = path.join(root, "observed-link-target.txt");
        yield* fs.writeFileString(
          scriptPath,
          [
            "#!/bin/sh",
            `readlink "$HOME/.gemini/antigravity-cli" > ${shellQuote(observedLinkTargetFile)}`,
            `printf '%s\\n' ${shellQuote(JSON.stringify(LIVE_QUOTA_PAYLOAD))}`,
            "",
          ].join("\n"),
        );
        yield* fs.chmod(scriptPath, 0o755);

        const launches: Array<{
          args: ReadonlyArray<string>;
          env: Record<string, string | undefined>;
          extendEnv: boolean | undefined;
        }> = [];
        const observedSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected command");
            const rawEnv = command.options.env ?? {};
            const env = Object.fromEntries(
              Object.entries(rawEnv).map(([k, v]) => [
                k,
                Redacted.isRedacted(v) ? Redacted.value(v) : v,
              ]),
            );
            launches.push({
              args: command.args.map(String),
              env,
              extendEnv: command.options.extendEnv,
            });
            return yield* baseSpawner.spawn(command);
          }),
        );

        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.succeed({ executablePath: scriptPath }),
          baseEnv: {
            PATH: hostPath,
            GEMINI_API_KEY: "must-be-stripped",
            GOOGLE_API_KEY: "must-be-stripped",
          },
          tempDirectory: runtimeTemp,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

        const first = yield* usage.probe;
        expect(first.unavailable).toBeUndefined();
        expect(first.windows).toEqual([
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
=======
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5
            usedPercent: 100,
            resetsAt: "2026-12-01T12:49:09.000Z",
            windowDurationMins: 7 * 24 * 60,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 100,
            resetsAt: "2026-12-03T10:00:11.000Z",
            windowDurationMins: 7 * 24 * 60,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads the CLI's own sign-in from the user's home without a profile token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: false,
          script: [
            `[ "$HOME" = ${USER_HOME} ] || { echo 'Error: Please sign in to view account usage.' >&2; exit 1; }`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const limits = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Gemini Models · 5-hour"],
          ["gemini-weekly", "Gemini Models · Weekly"],
          ["3p-5h", "Claude and GPT models · 5-hour"],
          ["3p-weekly", "Claude and GPT models · Weekly"],
        ]);
        expect(first.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(JSON.stringify(first)).not.toContain(rawSecretToken);

        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.args).toEqual(["usage", "--json"]);
        expect(launch.extendEnv).toBe(false);
        expect(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
        expect(launch.env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
        expect(launch.env.GEMINI_API_KEY).toBeUndefined();
        expect(launch.env.GOOGLE_API_KEY).toBeUndefined();
        expect(launch.env.HOME).toBeDefined();
        expect(launch.env.TMPDIR).toBeDefined();
        expect((yield* fs.readFileString(observedLinkTargetFile)).trim()).toBe(acpDir);
        // Scoped temp HOME and runtime temp dir must be cleaned up after the probe completes.
        expect(yield* fs.exists(launch.env.HOME!)).toBe(false);
        expect(yield* fs.exists(launch.env.TMPDIR!)).toBe(false);

        // Transient failure for the SAME account preserves last-good windows via resolveUsageLimitsAfterProbe.
        yield* fs.writeFileString(scriptPath, "#!/bin/sh\nexit 1\n");
        const sameAccountFailed = yield* usage.probe;
        expect(sameAccountFailed.unavailable?.reason).toBe("probeFailed");
        expect(sameAccountFailed.credentialFingerprint).toBe(first.credentialFingerprint);
        expect(resolveUsageLimitsAfterProbe({ published: first, probed: sameAccountFailed })).toBe(
          first,
        );

        // Switching the profile token changes credentialFingerprint so old limits are dropped even on probeFailed.
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({ token: { access_token: "secret-oauth-token-account-b" } }),
        );
        const switchedAccountFailed = yield* usage.probe;
        expect(switchedAccountFailed.unavailable?.reason).toBe("probeFailed");
        expect(switchedAccountFailed.credentialFingerprint).not.toBe(first.credentialFingerprint);
        expect(
          resolveUsageLimitsAfterProbe({ published: first, probed: switchedAccountFailed }),
        ).toBe(switchedAccountFailed);
      }),
  );

  live.skipIf(windowsHost)(
    "falls back to the user's normal HOME for oauth-business without a profile token and enforces timeout cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-quota-business-" });
        const profileDirectory = path.join(root, "profile");
        const userHome = path.join(root, "real-home");
        yield* fs.makeDirectory(userHome, { recursive: true });

        const okScript = path.join(root, "ok-agy.sh");
        yield* fs.writeFileString(
          okScript,
          `#!/bin/sh\nprintf '%s\\n' ${shellQuote(JSON.stringify(LIVE_QUOTA_PAYLOAD))}\n`,
        );
        yield* fs.chmod(okScript, 0o755);

        let seenHome: string | undefined;
        let seenSsh: string | undefined;
        let seenTmp: string | undefined;
        const observedSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected command");
            const rawEnv = command.options.env ?? {};
            const read = (k: string) => {
              const v = rawEnv[k];
              return Redacted.isRedacted(v) ? Redacted.value(v) : v;
            };
            seenHome = read("HOME");
            seenSsh = read("SSH_CONNECTION");
            seenTmp = read("TMPDIR");
            return yield* baseSpawner.spawn(command);
          }),
        );

        const businessUsage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-business",
          resolveExecutable: Effect.succeed({ executablePath: okScript }),
          baseEnv: { PATH: hostPath, HOME: userHome },
          userHome,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

        const result = yield* businessUsage.probe;
        expect(result.unavailable).toBeUndefined();
        expect(result.windows).toHaveLength(2);
        expect(seenHome).toBe(userHome);
        expect(seenSsh).toBeUndefined();
        expect(seenTmp).toBeDefined();
        expect(yield* fs.exists(seenTmp!)).toBe(false);

        // Timeout interrupts the hanging child and still removes the scoped temp directory.
        const slowScript = path.join(root, "slow-agy.sh");
        yield* fs.writeFileString(slowScript, "#!/bin/sh\nsleep 10\n");
        yield* fs.chmod(slowScript, 0o755);
        const slowUsage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-business",
          resolveExecutable: Effect.succeed({ executablePath: slowScript }),
          baseEnv: { PATH: hostPath, HOME: userHome },
          userHome,
          timeout: "150 millis",
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

        const timedOut = yield* slowUsage.probe;
        expect(timedOut.unavailable?.reason).toBe("probeFailed");
        expect(seenTmp).toBeDefined();
        expect(yield* fs.exists(seenTmp!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "falls back to agy -p /quota when the CLI does not know the usage subcommand",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-quota-legacy-" });
        const profileDirectory = path.join(root, "profile");
        const acpDir = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(acpDir, "antigravity-oauth-token"),
          '{"token":{"access_token":"secret-oauth-token"}}',
        );

        const scriptPath = path.join(root, "legacy-agy.sh");
        yield* fs.writeFileString(
          scriptPath,
          [
            "#!/bin/sh",
            'if [ "$1" = "usage" ]; then',
            '  echo "Error: unexpected argument \\"usage\\"." >&2',
            "  exit 2",
            "fi",
            `printf '%s\\n' ${shellQuote(JSON.stringify(LIVE_QUOTA_PAYLOAD))}`,
            "",
          ].join("\n"),
        );
        yield* fs.chmod(scriptPath, 0o755);

        const launches: Array<ReadonlyArray<string>> = [];
        const observedSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected command");
            launches.push(command.args.map(String));
            return yield* baseSpawner.spawn(command);
          }),
        );

        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.succeed({ executablePath: scriptPath }),
          baseEnv: { PATH: hostPath },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

        const result = yield* usage.probe;
        expect(result.unavailable).toBeUndefined();
        expect(result.windows.map((window) => window.id)).toEqual(["3p-weekly", "gemini-weekly"]);
        expect(launches).toEqual([
          ["usage", "--json"],
          ["-p", "/quota", "--output-format", "json"],
        ]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "reports no usage source instead of a failure when the profile-scoped CLI has no login",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-quota-signed-out-" });
        const profileDirectory = path.join(root, "profile");
        const acpDir = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        // The profile does hold a token; the CLI still cannot use it without the keychain login.
        yield* fs.writeFileString(
          path.join(acpDir, "acp_token.json"),
          JSON.stringify({ token: { access_token: "secret-profile-token" } }),
        );

        const scriptPath = path.join(root, "signed-out-agy.sh");
        yield* fs.writeFileString(
          scriptPath,
          [
            "#!/bin/sh",
            "echo 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' >&2",
            "exit 1",
            "",
          ].join("\n"),
        );
        yield* fs.chmod(scriptPath, 0o755);

        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.succeed({ executablePath: scriptPath }),
          baseEnv: { PATH: hostPath },
        });

        const result = yield* usage.probe;
        expect(result.windows).toEqual([]);
        expect(result.unavailable).toEqual({ reason: "unsupported" });
      }).pipe(Effect.provide(layerTest)),
  );
});
