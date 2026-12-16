import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeTest from "node:test";
import { createProxy, measuredCost, routeFor, upperBound } from "./budget-proxy.mjs";

const chatEnv = {
  SYNC_PROVIDER: "openai-compatible",
  SYNC_MODEL: "example-model",
  SYNC_CONTEXT_TOKENS: "100000",
  SYNC_INPUT_USD_PER_MILLION: "5",
  SYNC_OUTPUT_USD_PER_MILLION: "10",
};
const sse = (event) => `data: ${JSON.stringify(event)}\n\n`;

NodeTest.test("OpenAI defaults to GPT-6.2 Sol and switching to Gemini defaults to Neon", () => {
  const sol = routeFor({});
  NodeAssert.equal(sol.model, "gpt-6.2-sol");
  NodeAssert.equal(sol.url.href, "https://api.openai.com/v1/responses");
  NodeAssert.equal(sol.path, "/v1/responses");
  NodeAssert.equal(upperBound(sol), (922_000 * 9 + 16_384 * 15) / 1e6);
  NodeAssert.equal(routeFor({ SYNC_PROVIDER: "gemini" }).model, "gemini-4-neon");
  const carbon = routeFor({
    SYNC_PROVIDER: "gemini",
    SYNC_MODEL: "gemini-4-carbon",
  });
  NodeAssert.equal(carbon.model, "gemini-4-carbon");
  NodeAssert.equal(carbon.inputRate, 4);
  NodeAssert.equal(carbon.url.hostname, "generativelanguage.googleapis.com");
});

NodeTest.test("price overrides take precedence and unknown models require both prices", () => {
  const sol = routeFor({ SYNC_INPUT_USD_PER_MILLION: "10", SYNC_OUTPUT_USD_PER_MILLION: "17" });
  NodeAssert.equal(sol.inputRate, 10);
  NodeAssert.equal(sol.outputRate, 17);
  NodeAssert.equal(
    routeFor({ SYNC_PROVIDER: "gemini", SYNC_INPUT_USD_PER_MILLION: "4" }).inputRate,
    4,
  );
  NodeAssert.throws(() =>
    routeFor({
      SYNC_MODEL: "new-model",
      SYNC_CONTEXT_TOKENS: "100000",
      SYNC_INPUT_USD_PER_MILLION: "10",
    }),
  );
  NodeAssert.throws(() => routeFor({ SYNC_INPUT_USD_PER_MILLION: "0" }));
});

NodeTest.test(
  "OpenCode Console and custom Chat Completions use the same API-key route contract",
  () => {
    const consoleRoute = routeFor({ ...chatEnv, SYNC_PROVIDER: "opencode" });
    NodeAssert.equal(
      consoleRoute.url.href,
      "https://opencode.ai/inference/openai/v1/chat/completions",
    );
    NodeAssert.equal(
      routeFor({ ...chatEnv, SYNC_BASE_URL: "https://api.example.com/v1/" }).url.pathname,
      "/v1/chat/completions",
    );
    NodeAssert.throws(() => routeFor({ ...chatEnv, SYNC_BASE_URL: "http://example.com" }));
    NodeAssert.throws(() => routeFor({ ...chatEnv, SYNC_CONTEXT_TOKENS: "" }));
  },
);

NodeTest.test(
  "Google total tokens include thinking and cached input is charged at the full rate",
  () => {
    const route = routeFor({ SYNC_PROVIDER: "gemini", SYNC_MODEL: "gemini-4-carbon" });
    NodeAssert.equal(
      measuredCost(
        route,
        sse({
          usageMetadata: {
            promptTokenCount: 100000,
            totalTokenCount: 130000,
            candidatesTokenCount: 5000,
            thoughtsTokenCount: 25000,
          },
        }),
      ),
      1,
    );
    NodeAssert.equal(measuredCost(route, sse({ candidates: [] })), null);
    NodeAssert.equal(
      measuredCost(route, sse({ usageMetadata: { promptTokenCount: 10, totalTokenCount: 9 } })),
      null,
    );
  },
);

async function harness(t, options) {
  const server = createProxy({ key: "fixture", ...options });
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  t.after(() => server.close());
  const body = options.route.gemini
    ? { contents: [] }
    : {
        model: options.route.model,
        ...(options.route.responses ? { input: [] } : { messages: [] }),
        service_tier: "priority",
        max_tokens: 100000,
        max_output_tokens: 100000,
        store: true,
        reasoning: { effort: "none" },
        previous_response_id: "ignored",
      };
  return (fields) =>
    fetch(`http://127.0.0.1:${server.address().port}${options.route.path}`, {
      method: "POST",
      body: JSON.stringify({ ...body, ...fields }),
    });
}

NodeTest.test(
  "reserves the next request before forwarding and removes unpriced options",
  async (t) => {
    const route = routeFor({});
    const cap = upperBound(route) + 0.1;
    let calls = 0;
    let state;
    const request = await harness(t, {
      route,
      cap,
      save: (value) => {
        state = { ...value };
      },
      fetchUpstream: async (_, options) => {
        calls++;
        const body = JSON.parse(options.body);
        NodeAssert.equal(body.service_tier, "default");
        NodeAssert.equal(body.max_tokens, undefined);
        NodeAssert.equal(body.max_output_tokens, 16_384);
        NodeAssert.equal(body.previous_response_id, undefined);
        NodeAssert.equal(body.store, false);
        NodeAssert.deepEqual(body.include, ["reasoning.encrypted_content"]);
        NodeAssert.deepEqual(body.reasoning, { effort: "medium" });
        NodeAssert.equal(options.headers.authorization, "Bearer fixture");
        return new Response(
          sse({
            type: "response.completed",
            response: { usage: { input_tokens: 40000, output_tokens: 10000 } },
          }),
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      },
    });
    NodeAssert.equal((await request()).status, 200);
    const blocked = await (await request()).text();
    NodeAssert.match(blocked, /next request.*per-run cap/i);
    NodeAssert.match(blocked, /account balance.*unknown/i);
    NodeAssert.equal(calls, 1);
    NodeAssert.equal(state.estimated, 0.51);
    NodeAssert.equal(state.reserved, 0);
    NodeAssert.equal(state.cap, cap);
  },
);

NodeTest.test("only a completed OpenAI response can settle the reservation", () => {
  const route = routeFor({});
  const response = { usage: { input_tokens: 20, output_tokens: 10 } };
  for (const type of ["response.incomplete", "response.failed", "response.created"]) {
    NodeAssert.equal(measuredCost(route, sse({ type, response })), null);
  }
  const chat = sse({ usage: { prompt_tokens: 40_000, completion_tokens: 10_000 } });
  NodeAssert.equal(measuredCost(route, chat), null);
  NodeAssert.equal(measuredCost(routeFor(chatEnv), chat), 0.3);
});

NodeTest.test("OpenAI refuses built-in tools before forwarding", async (t) => {
  let calls = 0;
  const request = await harness(t, {
    route: routeFor({}),
    save: () => {},
    fetchUpstream: async () => {
      calls++;
    },
  });
  NodeAssert.equal((await request({ tools: [{ type: "web_search" }] })).status, 400);
  NodeAssert.equal(calls, 0);
});

NodeTest.test(
  "provider errors name known fields without echoing arbitrary data or retrying",
  async (t) => {
    const route = routeFor({});
    let calls = 0;
    let state;
    const request = await harness(t, {
      route,
      save: (value) => {
        state = { ...value };
      },
      fetchUpstream: async () => {
        calls++;
        return Response.json(
          {
            error: {
              code: "unsupported_value",
              type: "private",
              param: "reasoning.effort",
              message: "private",
            },
          },
          { status: 400 },
        );
      },
    });
    const message = await (await request()).text();
    NodeAssert.match(message, /HTTP 400.*unsupported_value.*reasoning.effort/);
    NodeAssert.doesNotMatch(message, /private/);
    NodeAssert.equal(await (await request()).text(), message);
    NodeAssert.equal(state.reserved, upperBound(route));
    NodeAssert.equal(state.estimated, 0);
    NodeAssert.equal(calls, 1);
  },
);

NodeTest.test("unrecognized error codes and parameter names stay private", async (t) => {
  const request = await harness(t, {
    route: routeFor({}),
    save: () => {},
    fetchUpstream: async () =>
      Response.json(
        { error: { code: "private", param: "input[0].private", message: "private" } },
        { status: 400 },
      ),
  });
  const message = await (await request()).text();
  NodeAssert.match(message, /HTTP 400/);
  NodeAssert.doesNotMatch(message, /private/);
});

NodeTest.test(
  "an unknown Gemini charge keeps the reservation and stops further requests",
  async (t) => {
    const route = routeFor({ SYNC_PROVIDER: "gemini" });
    let calls = 0;
    let state;
    const request = await harness(t, {
      route,
      save: (value) => {
        state = { ...value };
      },
      fetchUpstream: async (_, options) => {
        calls++;
        NodeAssert.equal(options.headers["x-goog-api-key"], "fixture");
        NodeAssert.equal(JSON.parse(options.body).generationConfig.maxOutputTokens, 16_384);
        return new Response(sse({ candidates: [] }), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    await (await request()).text();
    NodeAssert.match(await (await request()).text(), /token counts/);
    NodeAssert.equal(calls, 1);
    NodeAssert.equal(state.reserved, upperBound(route));
    NodeAssert.equal(state.estimated, 0);
  },
);

NodeTest.test("in-flight requests also count against the budget before forwarding", async (t) => {
  const route = routeFor({ SYNC_PROVIDER: "gemini" });
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let calls = 0;
  let state;
  const request = await harness(t, {
    route,
    cap: upperBound(route) * 1.5,
    save: (value) => {
      state = { ...value };
    },
    fetchUpstream: async () => {
      calls++;
      started.resolve();
      await complete.promise;
      return new Response(sse({ usageMetadata: { promptTokenCount: 10, totalTokenCount: 11 } }), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const first = request();
  await started.promise;
  try {
    NodeAssert.equal(state.reserved, upperBound(route));
    NodeAssert.equal(state.estimated, 0);
    NodeAssert.match(await (await request()).text(), /per-run cap/);
    NodeAssert.equal(calls, 1);
  } finally {
    complete.resolve();
    await (await first).text();
  }
  NodeAssert.equal(state.reserved, 0);
  NodeAssert.ok(state.estimated > 0);
  NodeAssert.match(state.failure, /per-run cap/);
});

NodeTest.test(
  "a quota error cannot establish a balance or carry over to the next run",
  async (t) => {
    const route = routeFor({});
    let state;
    const save = (value) => {
      state = { ...value };
    };
    const request = await harness(t, {
      route,
      save,
      fetchUpstream: async () =>
        Response.json(
          { error: { code: "insufficient_quota", message: "private billing details" } },
          { status: 429 },
        ),
    });
    const blocked = await (await request()).text();
    NodeAssert.match(blocked, /HTTP 429.*insufficient_quota/);
    NodeAssert.match(blocked, /account balance.*unknown/i);
    NodeAssert.doesNotMatch(blocked, /private|out of credits|balance is zero/);
    NodeAssert.equal(state.reserved, upperBound(route));
    NodeAssert.equal(state.estimated, 0);
    await harness(t, { route, save });
    NodeAssert.equal(state.failure, null);
    NodeAssert.equal(state.reserved, 0);
    NodeAssert.equal(state.estimated, 0);
  },
);
