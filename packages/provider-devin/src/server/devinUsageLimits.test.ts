import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { DEVIN_POOL_ACCOUNTS_ENV, makeDevinUsageLimitsReader } from "./devinUsageLimits.ts";

const FUTURE_RESET = 4070908800;
const FUTURE_RESET_ISO = "2099-01-01T00:00:00.000Z";

/** Answers each probe from the API key in its body; counts requests per key. */
function quotaServer(answer: (key: string) => Response) {
  const requests: string[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.url).toBe(
        "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
      );
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              metadata: { apiKey: string };
            })
          : undefined;
      const key = body?.metadata.apiKey ?? "";
      requests.push(key);
      return HttpClientResponse.fromWeb(request, answer(key));
    }),
  );
  return { client, requests };
}

const status = (planStatus: Record<string, unknown>) =>
  Response.json({ userStatus: { planStatus } });

const writeJson = (file: string, value: unknown) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(file, JSON.stringify(value)));

it.layer(NodeServices.layer)("Devin usage limits", (it) => {
  it.effect(
    "reads the selected pool folder with safe labels and keeps a failing account's last reading",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const pool = path.join(home, ".config", "devin-cli-proxy", "accounts");
        yield* fs.makeDirectory(pool, { recursive: true });
        yield* writeJson(path.join(pool, "a.json"), {
          type: "devin",
          api_key: "fixture-key-ada",
          session_token: "fixture-session-ada",
          user_name: "Ada Lovelace",
          email: "ada@example.com",
        });
        yield* writeJson(path.join(pool, "b.json"), {
          type: "devin",
          session_token: "fixture-key-bob",
          user_name: "bob@example.com",
          email: "bob@example.com",
        });
        yield* writeJson(path.join(pool, "c.json"), {
          type: "devin",
          api_key: "fixture-key-off",
          disabled: true,
        });
        yield* writeJson(path.join(pool, "d.json"), { type: "other", api_key: "fixture-key-x" });
        yield* fs.writeFileString(path.join(pool, "notes.txt"), "fixture-key-txt");

        let adaFails = false;
        const server = quotaServer((key) =>
          key === "fixture-key-ada"
            ? adaFails
              ? new Response("fixture-key-ada", { status: 503 })
              : status({
                  dailyQuotaRemainingPercent: 0,
                  dailyQuotaResetAtUnix: FUTURE_RESET,
                  weeklyQuotaResetAtUnix: FUTURE_RESET,
                  overageBalanceMicros: "2500000",
                  planInfo: { planName: "Pro" },
                })
            : status({
                dailyQuotaRemainingPercent: 50,
                dailyQuotaResetAtUnix: FUTURE_RESET,
                weeklyQuotaRemainingPercent: 80,
                weeklyQuotaResetAtUnix: FUTURE_RESET,
                planInfo: { planName: "Pro" },
              }),
        );
        const reader = yield* makeDevinUsageLimitsReader(
          { HOME: home },
          { accountsDirectory: pool },
        ).pipe(Effect.provideService(HttpClient.HttpClient, server.client));

        const initial = yield* reader.read;
        // api_key is preferred over session_token, as devin-cli-proxy's picker signs with it.
        expect(server.requests.toSorted()).toEqual(["fixture-key-ada", "fixture-key-bob"]);
        expect(initial.plan).toBe("Pro");
        expect(initial.usageDriver).toBe("devin");
        expect(
          initial.windows
            .map(({ label, usedPercent, resetsAt }) => ({ label, usedPercent, resetsAt }))
            .toSorted(
              (left, right) =>
                left.label.localeCompare(right.label) || left.usedPercent - right.usedPercent,
            ),
        ).toEqual([
          { label: "Daily", usedPercent: 50, resetsAt: FUTURE_RESET_ISO },
          { label: "Daily", usedPercent: 100, resetsAt: FUTURE_RESET_ISO },
          { label: "Weekly", usedPercent: 20, resetsAt: FUTURE_RESET_ISO },
          { label: "Weekly", usedPercent: 100, resetsAt: FUTURE_RESET_ISO },
        ]);
        expect(initial.pooledAccounts?.map((account) => account.label)).toEqual(["Ada", "Devin 2"]);
        const ada = initial.pooledAccounts?.find((account) => account.label === "Ada");
        expect(ada?.windowIds).toHaveLength(2);
        const serialized = JSON.stringify(initial);
        for (const secret of ["fixture-", "example.com", "Lovelace", "bob"]) {
          expect(serialized).not.toContain(secret);
        }

        adaFails = true;
        yield* TestClock.adjust("1 minute");
        yield* reader.invalidate;
        const refreshed = yield* reader.read;
        expect(server.requests).toHaveLength(4);
        const adaWindows = (limits: typeof initial) =>
          limits.windows.filter((window) => ada?.windowIds.includes(window.id));
        expect(adaWindows(refreshed)).toEqual(adaWindows(initial));
        expect(refreshed.pooledAccounts?.find((account) => account.label === "Ada")).toEqual(ada);
        const bobChecked = refreshed.pooledAccounts?.find(
          (account) => account.label === "Devin 2",
        )?.checkedAt;
        expect(bobChecked).not.toBe(ada?.checkedAt);
        expect(refreshed.checkedAt).toBe(bobChecked);
        expect(JSON.stringify(refreshed)).not.toContain("fixture-");

        yield* fs.remove(path.join(pool, "a.json"));
        const afterRemoval = yield* reader.read;
        expect(afterRemoval.pooledAccounts?.map((account) => account.label)).toEqual(["Devin 1"]);
        expect(afterRemoval.windows.map((window) => window.label)).toEqual(["Daily", "Weekly"]);
      }),
  );

  it.effect("uses a configured accounts folder and an explicit pool variable before it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const folder = path.join(home, "pool");
      yield* fs.makeDirectory(folder);
      for (const name of ["one", "two"]) {
        yield* writeJson(path.join(folder, `${name}.json`), {
          type: "devin",
          api_key: `fixture-${name}`,
          user_name: "Sam",
        });
      }
      const server = quotaServer(() => status({ dailyQuotaRemainingPercent: 10 }));
      const configured = yield* makeDevinUsageLimitsReader(
        { HOME: home, WINDSURF_API_KEY: "fixture-env" },
        { accountsDirectory: folder },
      ).pipe(Effect.provideService(HttpClient.HttpClient, server.client));
      const pooled = yield* configured.read;
      expect(server.requests.toSorted()).toEqual(["fixture-one", "fixture-two"]);
      // Two accounts with one first name stay distinguishable.
      expect(pooled.pooledAccounts?.map((account) => account.label)).toEqual(["Sam", "Devin 2"]);

      const explicit = yield* makeDevinUsageLimitsReader(
        {
          HOME: home,
          [DEVIN_POOL_ACCOUNTS_ENV]: JSON.stringify([
            path.join(folder, "two.json"),
            "relative.json",
          ]),
        },
        { accountsDirectory: folder },
      ).pipe(Effect.provideService(HttpClient.HttpClient, server.client));
      expect((yield* explicit.read).windows).toHaveLength(1);
      expect(server.requests.at(-1)).toBe("fixture-two");

      const malformed = yield* makeDevinUsageLimitsReader(
        { HOME: home, [DEVIN_POOL_ACCOUNTS_ENV]: "not json" },
        { accountsDirectory: folder },
      ).pipe(Effect.provideService(HttpClient.HttpClient, server.client));
      expect((yield* malformed.read).unavailable?.reason).toBe("unsupported");
      expect(server.requests).toHaveLength(3);
    }),
  );

  it.effect("reports a used-up quota as 0% remaining, never coercing a blank to zero", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      // TestClock starts at the epoch, so 2099 is ahead and 2023 behind.
      yield* TestClock.setTime(Date.parse("2026-11-29T00:00:00.000Z"));
      const past = 1_700_000_000;
      const read = (planStatus: Record<string, unknown>) =>
        Effect.gen(function* () {
          const reader = yield* makeDevinUsageLimitsReader({
            HOME: home,
            WINDSURF_API_KEY: "fixture-env",
          }).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              quotaServer(() => status(planStatus)).client,
            ),
          );
          const limits = yield* reader.read;
          return Object.fromEntries(
            limits.windows.map((window) => [
              window.kind === "session" ? "daily" : "weekly",
              [window.usedPercent, window.resetsAt ?? null],
            ]),
          );
        });
      const spent = [100, FUTURE_RESET_ISO];

      expect(
        yield* read({ dailyQuotaRemainingPercent: 0, dailyQuotaResetAtUnix: FUTURE_RESET }),
      ).toEqual({ daily: spent });
      expect(
        yield* read({
          weeklyQuotaRemainingPercent: "0",
          weeklyQuotaResetAtUnix: `${FUTURE_RESET}`,
        }),
      ).toEqual({ weekly: spent });
      // Devin drops the weekly percent on overage, whatever the overage balance is.
      for (const overageBalanceMicros of [0, "0", -5, 1_000_000, undefined]) {
        expect(
          yield* read({
            weeklyQuotaResetAtUnix: FUTURE_RESET,
            ...(overageBalanceMicros === undefined ? {} : { overageBalanceMicros }),
          }),
        ).toEqual({ weekly: spent });
      }
      for (const blank of [null, "", false, "n/a"]) {
        expect(
          yield* read({
            dailyQuotaRemainingPercent: blank,
            dailyQuotaResetAtUnix: FUTURE_RESET,
            weeklyQuotaRemainingPercent: blank,
            weeklyQuotaResetAtUnix: FUTURE_RESET,
          }),
        ).toEqual({ daily: spent, weekly: spent });
        // Without a reset still ahead a blank is no reading at all.
        expect(
          yield* read({
            dailyQuotaRemainingPercent: blank,
            weeklyQuotaRemainingPercent: blank,
            weeklyQuotaResetAtUnix: past,
          }),
        ).toEqual({});
      }
      expect(
        yield* read({
          dailyQuotaRemainingPercent: 62.5,
          weeklyQuotaRemainingPercent: 140,
          weeklyQuotaResetAtUnix: past,
        }),
      ).toEqual({ daily: [37.5, null], weekly: [0, "2023-11-14T22:13:20.000Z"] });
    }),
  );

  it.effect("keeps a pooled account id stable when the same key is stored in another file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const files = [
        path.join(home, "machine-a", "ada.json"),
        path.join(home, "machine-b", "work.json"),
      ];
      for (const file of files) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* writeJson(file, { type: "devin", api_key: "fixture-same-key" });
      }
      const server = quotaServer(() => status({ dailyQuotaRemainingPercent: 50 }));
      const readAccount = (file: string) =>
        Effect.gen(function* () {
          const reader = yield* makeDevinUsageLimitsReader({
            HOME: home,
            [DEVIN_POOL_ACCOUNTS_ENV]: JSON.stringify([file]),
          }).pipe(Effect.provideService(HttpClient.HttpClient, server.client));
          return yield* reader.read;
        });

      const [first, second] = yield* Effect.all([readAccount(files[0]!), readAccount(files[1]!)]);
      expect(first.pooledAccounts?.[0]?.id).toBe(second.pooledAccounts?.[0]?.id);
      expect(first.windows[0]?.id).toBe(second.windows[0]?.id);
    }),
  );

  it.effect("requires the native credential origin and prefers an API key variable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const folder = path.join(home, ".local", "share", "devin");
      yield* fs.makeDirectory(folder, { recursive: true });
      const ambientPool = path.join(home, ".config", "devin-cli-proxy", "accounts");
      yield* fs.makeDirectory(ambientPool, { recursive: true });
      yield* writeJson(path.join(ambientPool, "other.json"), {
        type: "devin",
        api_key: "fixture-unrelated",
      });
      const save = (origin: string) =>
        fs.writeFileString(
          path.join(folder, "credentials.toml"),
          `api_server_url = "${origin}"\nwindsurf_api_key = "fixture-saved"\n`,
        );
      const server = quotaServer(() => status({ weeklyQuotaRemainingPercent: 25 }));
      const make = (environment: NodeJS.ProcessEnv) =>
        makeDevinUsageLimitsReader({ HOME: home, ...environment }).pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );

      yield* save("https://unknown.example");
      expect((yield* (yield* make({})).read).unavailable?.reason).toBe("unsupported");
      expect(server.requests).toEqual([]);

      yield* save("https://server.codeium.com");
      expect((yield* (yield* make({})).read).windows).toMatchObject([
        { id: "devin-direct-weekly", label: "Weekly", usedPercent: 75 },
      ]);
      expect(server.requests).toEqual(["fixture-saved"]);

      yield* (yield* make({ WINDSURF_API_KEY: " fixture-env " })).read;
      expect(server.requests.at(-1)).toBe("fixture-env");

      const elsewhere = yield* make({
        WINDSURF_API_KEY: "fixture-env",
        DEVIN_API_SERVER_URL: "https://devin.internal.example",
      });
      expect((yield* elsewhere.read).unavailable?.reason).toBe("unsupported");
      expect(server.requests).toHaveLength(2);
    }),
  );

  it.effect("caches a full reading until it ages out or is invalidated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const server = quotaServer(() => status({ dailyQuotaRemainingPercent: 90 }));
      const reader = yield* makeDevinUsageLimitsReader({
        HOME: home,
        WINDSURF_API_KEY: "fixture-env",
      }).pipe(Effect.provideService(HttpClient.HttpClient, server.client));
      yield* reader.read;
      yield* reader.read;
      expect(server.requests).toHaveLength(1);
      yield* reader.invalidate;
      yield* reader.read;
      expect(server.requests).toHaveLength(2);
      yield* TestClock.adjust("61 seconds");
      yield* reader.read;
      expect(server.requests).toHaveLength(3);
    }),
  );

  it.effect("fails a probe that follows a redirect, without a stale fallback", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      let redirect: RequestRedirect | undefined;
      const reader = yield* makeDevinUsageLimitsReader({
        HOME: home,
        WINDSURF_API_KEY: "fixture-env",
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async (_input, init) => {
          redirect = init?.redirect;
          return new Response(null, {
            status: 307,
            headers: { location: "https://different.example/" },
          });
        }),
      );
      const limits = yield* reader.read;
      expect(limits.unavailable?.reason).toBe("probeFailed");
      expect(JSON.stringify(limits)).not.toContain("fixture-");
      expect(redirect).toBe("error");
    }),
  );
});
