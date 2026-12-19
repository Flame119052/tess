import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      account_id?: string;
      chatgpt_account_id?: string;
      plan_type?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown };
    cooldownStatus?: number;
    models?: (name: string) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

describe("CLIProxyAPI hub failures", () => {
  it.effect("does not follow a redirect from the hub", () =>
    Effect.gen(function* () {
      const redirectModes: Array<string | undefined> = [];
      // Stands in for fetch: following the hub's redirect would reach a host that answers.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(NodeCrypto.layer),
      );
      yield* Effect.flip(api.readAccounts(config));
      expect(redirectModes).toEqual(["error"]);
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          { id: "secondary", usedPercent: 78, kind: "weekly" },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html?tab=accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("keeps usage when the credits endpoint fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, body: { token: "do-not-publish" } }
            : { status: 200, body: { rate_limit: { primary_window: { used_percent: 12 } } } },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : { rate_limit: { primary_window: { used_percent: 12 } } },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "grok", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({ accounts: [], unreadProviders: [] });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "gemini.json", auth_index: "g", provider: "antigravity" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["antigravity", "kimi-ai"],
      });
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect(
    "reads two distinct Codex Hub accounts including top-level account_id and plan_type",
    () =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "pro100.json",
              auth_index: "idx-pro",
              provider: "codex",
              email: "owner@example.com",
              id_token: { chatgpt_account_id: "ws-pro100", plan_type: "prolite" },
            },
            {
              id: "plus.json",
              auth_index: "idx-plus",
              provider: "codex",
              email: "owner@example.com",
              account_id: "ws-plus",
              plan_type: "plus",
            } as (typeof accounts)[number] & { account_id: string; plan_type: string },
          ],
          upstream: (request) => {
            if (request.url?.endsWith("/rate-limit-reset-credits")) {
              return { status: 200, body: { credits: [] } };
            }
            const isPro = request.auth_index === "idx-pro";
            expect(request.header?.["Chatgpt-Account-Id"]).toBe(isPro ? "ws-pro100" : "ws-plus");
            return {
              status: 200,
              body: {
                plan_type: isPro ? "prolite" : "plus",
                rate_limit: {
                  primary_window: {
                    used_percent: isPro ? 12 : 48,
                    reset_at: 4070908800,
                    limit_window_seconds: 18000,
                  },
                  secondary_window: {
                    used_percent: isPro ? 20 : 65,
                    reset_at: 4071513600,
                    limit_window_seconds: 604800,
                  },
                },
              },
            };
          },
        });
        const api = yield* test.api;
        const result = yield* api.readAccounts(config);
        expect(result.accounts).toHaveLength(2);
        expect(
          result.accounts.map((account) => ({
            id: account.id,
            email: account.email,
            workspaceId: account.workspaceId,
            plan: account.plan,
            primaryUsed: account.usageLimits.windows[0]?.usedPercent,
            secondaryUsed: account.usageLimits.windows[1]?.usedPercent,
          })),
        ).toEqual([
          {
            id: "pro100.json",
            email: "owner@example.com",
            workspaceId: "ws-pro100",
            plan: "ChatGPT Pro 100 Subscription",
            primaryUsed: 12,
            secondaryUsed: 20,
          },
          {
            id: "plus.json",
            email: "owner@example.com",
            workspaceId: "ws-plus",
            plan: "ChatGPT Plus Subscription",
            primaryUsed: 48,
            secondaryUsed: 65,
          },
        ]);
      }),
  );

  it.effect(
    "parses two Codex Hub accounts and a Claude account from one hub without merging them",
    () =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "codex-pro100.json",
              auth_index: "idx-pro100",
              provider: "codex",
              email: "owner@example.com",
              account_id: "acct-pro100",
              plan_type: "prolite",
            },
            {
              id: "codex-plus.json",
              auth_index: "idx-plus",
              provider: "codex",
              email: "owner@example.com",
              account_id: "acct-plus",
              plan_type: "plus",
            },
            {
              id: "claude.json",
              auth_index: "idx-claude",
              provider: "claude",
              email: "owner@example.com",
            },
          ],
          upstream: (request) => {
            if (request.url?.endsWith("/rate-limit-reset-credits")) {
              return { status: 200, body: { credits: [] } };
            }
            if (request.url === "https://api.anthropic.com/api/oauth/usage") {
              expect(request.header?.["User-Agent"]).toMatch(/^claude-code\//);
              return {
                status: 200,
                body: {
                  five_hour: { utilization: 33, resets_at: "2026-12-18T12:00:00Z" },
                  seven_day: { utilization: 71, resets_at: "2026-12-24T00:00:00Z" },
                },
              };
            }
            const isPro = request.auth_index === "idx-pro100";
            expect(request.header?.["Chatgpt-Account-Id"]).toBe(
              isPro ? "acct-pro100" : "acct-plus",
            );
            return {
              status: 200,
              body: {
                plan_type: isPro ? "prolite" : "plus",
                rate_limit: {
                  primary_window: {
                    used_percent: isPro ? 12 : 48,
                    reset_at: 4070908800,
                    limit_window_seconds: 18000,
                  },
                  secondary_window: {
                    used_percent: isPro ? 20 : 65,
                    reset_at: 4071513600,
                    limit_window_seconds: 604800,
                  },
                },
              },
            };
          },
        });
        const api = yield* test.api;
        const first = yield* api.readAccounts(config);
        const second = yield* api.readAccounts(config);

        expect(first.unreadProviders).toEqual([]);
        expect(first.accounts).toHaveLength(3);
        const byId = new Map(first.accounts.map((account) => [account.id, account]));
        const pro = byId.get("codex-pro100.json");
        const plus = byId.get("codex-plus.json");
        const claude = byId.get("claude.json");

        expect(pro).toMatchObject({
          driver: "codex",
          email: "owner@example.com",
          workspaceId: "acct-pro100",
          plan: "ChatGPT Pro 100 Subscription",
        });
        expect(
          pro?.usageLimits.windows.map(({ id, kind, usedPercent }) => ({
            id,
            kind,
            usedPercent,
          })),
        ).toEqual([
          { id: "primary", kind: "session", usedPercent: 12 },
          { id: "secondary", kind: "weekly", usedPercent: 20 },
        ]);

        expect(plus).toMatchObject({
          driver: "codex",
          email: "owner@example.com",
          workspaceId: "acct-plus",
          plan: "ChatGPT Plus Subscription",
        });
        expect(
          plus?.usageLimits.windows.map(({ id, kind, usedPercent }) => ({
            id,
            kind,
            usedPercent,
          })),
        ).toEqual([
          { id: "primary", kind: "session", usedPercent: 48 },
          { id: "secondary", kind: "weekly", usedPercent: 65 },
        ]);

        expect(claude).toMatchObject({
          driver: "claudeAgent",
          email: "owner@example.com",
          plan: "Claude Subscription",
        });
        expect(
          claude?.usageLimits.windows.map(({ id, kind, usedPercent }) => ({
            id,
            kind,
            usedPercent,
          })),
        ).toEqual([
          { id: "five_hour", kind: "session", usedPercent: 33 },
          { id: "seven_day", kind: "weekly", usedPercent: 71 },
        ]);

        expect(pro?.id).not.toBe(plus?.id);
        expect(pro?.workspaceId).toBe("acct-pro100");
        expect(plus?.workspaceId).toBe("acct-plus");
        expect(pro?.workspaceId).not.toBe(plus?.workspaceId);

        const identitiesById = (result: typeof first) =>
          Object.fromEntries(
            result.accounts.map((account) => [
              account.id,
              {
                driver: account.driver,
                email: account.email,
                workspaceId: account.workspaceId,
                plan: account.plan,
              },
            ]),
          );
        expect(identitiesById(second)).toEqual(identitiesById(first));
      }),
  );
});

describe("CLIProxyAPI hub accounts", () => {
  const hubFiles = [
    {
      id: "codex-pro.json",
      name: "codex-pro.json",
      auth_index: "pro",
      provider: "codex",
      email: "owner@example.com",
      id_token: { chatgpt_account_id: "acct-pro100", plan_type: "prolite" },
    },
    {
      id: "codex-plus.json",
      name: "codex-plus.json",
      auth_index: "plus",
      provider: "codex",
      email: "second@example.com",
      id_token: { chatgpt_account_id: "acct-plus", plan_type: "plus" },
    },
    { id: "unnamed.json", auth_index: "x", provider: "codex", email: "unnamed@example.com" },
  ];

  function hub(answer: (path: string, url: URL, body: unknown) => Response) {
    const requests: Array<{ method: string; path: string; query: string; body?: unknown }> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        expect(request.headers.authorization).toBe("Bearer management-secret");
        const url = new URL(request.url);
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined;
        requests.push({
          method: request.method,
          path: url.pathname,
          query: url.search,
          ...(body === undefined ? {} : { body }),
        });
        if (url.pathname.endsWith("/auth-files") && request.method === "GET") {
          return HttpClientResponse.fromWeb(request, Response.json({ files: hubFiles }));
        }
        return HttpClientResponse.fromWeb(request, answer(url.pathname, url, body));
      }),
    );
    return {
      requests,
      api: makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeCrypto.layer),
      ),
    };
  }

  it.effect("starts the hub's own Codex sign-in and keeps only an HTTPS sign-in page", () =>
    Effect.gen(function* () {
      const signIn = "https://auth.openai.com/oauth/authorize?client_id=x&state=codex-1";
      const ok = hub(() => Response.json({ status: "ok", url: signIn, state: "codex-1" }));
      const api = yield* ok.api;
      expect(yield* api.startSignIn(config)).toEqual({ url: signIn, state: "codex-1" });
      expect(ok.requests).toEqual([
        {
          method: "GET",
          path: "/v0/management/codex-auth-url",
          query: "?is_webui=true",
        },
      ]);

      const fromUrl = yield* hub(() => Response.json({ status: "ok", url: signIn })).api;
      expect((yield* fromUrl.startSignIn(config)).state).toBe("codex-1");

      const unsafe = yield* hub(() =>
        Response.json({ status: "ok", url: "javascript:alert(1)", state: "codex-1" }),
      ).api;
      expect((yield* Effect.flip(unsafe.startSignIn(config))).detail).toBe(
        "The hub did not start a sign-in.",
      );
    }),
  );

  it.effect("opens only OpenAI's own sign-in page, bound to its one state", () =>
    Effect.gen(function* () {
      const refused = [
        // Another origin, and the right host smuggled into the credentials.
        { url: "https://hub.test/oauth/authorize?state=codex-1" },
        { url: "https://auth.openai.com.hub.test/oauth/authorize?state=codex-1" },
        { url: "https://owner:secret@auth.openai.com/oauth/authorize?state=codex-1" },
        // An unexpected port, and a page that is not HTTPS.
        { url: "https://auth.openai.com:8443/oauth/authorize?state=codex-1" },
        { url: "http://auth.openai.com/oauth/authorize?state=codex-1" },
        // A page with no state of its own, though the hub reported one.
        { url: "https://auth.openai.com/oauth/authorize", state: "codex-1" },
        // Two state parameters, equal or not, and one that is only blank.
        { url: "https://auth.openai.com/oauth/authorize?state=codex-1&state=codex-1" },
        { url: "https://auth.openai.com/oauth/authorize?state=codex-1&state=other" },
        { url: "https://auth.openai.com/oauth/authorize?state=%20", state: " " },
        // A reported state that is not the page's own value, however near.
        { url: "https://auth.openai.com/oauth/authorize?state=other", state: "codex-1" },
        { url: "https://auth.openai.com/oauth/authorize?state=codex-1", state: "codex-1 " },
        { url: "https://auth.openai.com/oauth/authorize?state=codex-1", state: "Codex-1" },
      ];
      for (const answer of refused) {
        const api = yield* hub(() => Response.json({ status: "ok", ...answer })).api;
        expect((yield* Effect.flip(api.startSignIn(config))).detail).toBe(
          "The hub did not start a sign-in.",
        );
      }
    }),
  );

  it.effect("reports a pending, finished or failed sign-in by its state", () =>
    Effect.gen(function* () {
      for (const [answer, status] of [
        ["wait", "waiting"],
        ["ok", "complete"],
        ["error", "failed"],
      ] as const) {
        const fake = hub(() => Response.json({ status: answer, error: "secret detail" }));
        const api = yield* fake.api;
        expect(yield* api.checkSignIn(config, "codex-1", undefined)).toEqual({ status });
        expect(fake.requests).toEqual([
          {
            method: "GET",
            path: "/v0/management/get-auth-status",
            query: "?state=codex-1",
          },
        ]);
      }
    }),
  );

  it.effect("hands a pasted callback to the hub only when it belongs to this sign-in", () =>
    Effect.gen(function* () {
      const fake = hub((path) =>
        Response.json(path.endsWith("/get-auth-status") ? { status: "ok" } : { status: "ok" }),
      );
      const api = yield* fake.api;
      const redirect = "http://localhost:1455/auth/callback?code=abc&state=codex-1";
      expect(yield* api.checkSignIn(config, "codex-1", redirect)).toEqual({ status: "complete" });
      expect(fake.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "POST /v0/management/oauth-callback",
        "GET /v0/management/get-auth-status",
      ]);
      expect(fake.requests[0]?.body).toEqual({
        provider: "codex",
        state: "codex-1",
        redirect_url: redirect,
      });

      const other = hub(() => Response.json({ status: "ok" }));
      const otherApi = yield* other.api;
      const error = yield* Effect.flip(
        otherApi.checkSignIn(
          config,
          "codex-1",
          "http://localhost:1455/auth/callback?code=abc&state=codex-2",
        ),
      );
      expect(error.detail).toBe("Paste the full address from the browser after signing in.");
      expect(other.requests).toEqual([]);
    }),
  );

  it.effect("removes exactly the account shown, by the hub's file name", () =>
    Effect.gen(function* () {
      const fake = hub(() => Response.json({ status: "ok" }));
      const api = yield* fake.api;
      yield* api.removeAccount(config, "codex-plus.json", "second@example.com");
      expect(fake.requests.map(({ method, path, query }) => `${method} ${path}${query}`)).toEqual([
        "GET /v0/management/auth-files",
        "DELETE /v0/management/auth-files?name=codex-plus.json",
      ]);

      for (const [id, email, detail] of [
        [
          "codex-plus.json",
          "owner@example.com",
          "That account is no longer on the hub. Refresh to see its current accounts.",
        ],
        [
          "gone.json",
          undefined,
          "That account is no longer on the hub. Refresh to see its current accounts.",
        ],
        [
          "unnamed.json",
          "unnamed@example.com",
          "This hub does not name the account's file. Remove it in the hub's own panel.",
        ],
      ] as const) {
        const refused = hub(() => Response.json({ status: "ok" }));
        const refusedApi = yield* refused.api;
        expect((yield* Effect.flip(refusedApi.removeAccount(config, id, email))).detail).toBe(
          detail,
        );
        expect(refused.requests.some(({ method }) => method === "DELETE")).toBe(false);
      }
    }),
  );
});
