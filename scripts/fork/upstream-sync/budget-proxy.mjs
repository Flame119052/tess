import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const CAP_USD = 80;
const GEMINI_RATES = {
  "gemini-4-carbon": [4, 20],
  "gemini-4-hydrogen": [1.5, 7.5],
  "gemini-4-neon": [3, 15],
};

export function routeFor(env) {
  const provider = env.SYNC_PROVIDER || "openai";
  const gemini = provider === "gemini";
  const responses = provider === "openai";
  const model =
    env.SYNC_MODEL || ({ openai: "gpt-6.2-sol", gemini: "gemini-4-neon" }[provider] ?? "");
  const modelId = gemini ? /^[\w-]+$/ : /^[\w.-]+(?:\/[\w.-]+)*$/;
  if (!modelId.test(model)) throw new Error("Set SYNC_MODEL to an API model ID.");

  let url;
  switch (provider) {
    case "openai":
      url = new URL("https://api.openai.com/v1/responses");
      break;
    case "gemini":
      url = new URL(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      );
      break;
    case "opencode":
      url = new URL("https://opencode.ai/inference/openai/v1/chat/completions");
      break;
    case "openai-compatible":
      url = new URL(
        `${(env.SYNC_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "")}/chat/completions`,
      );
      break;
    default:
      throw new Error("SYNC_PROVIDER must be openai, gemini, opencode, or openai-compatible.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.search && !gemini) ||
    url.hash
  ) {
    throw new Error("Inference requires an HTTPS API endpoint without embedded credentials.");
  }

  const rates = gemini && Object.hasOwn(GEMINI_RATES, model) ? GEMINI_RATES[model] : undefined;
  const sol = responses && model === "gpt-6.2-sol";
  // Reserve long-context Standard rates, including the 30-minute cache write surcharge.
  const inputRate = Number(env.SYNC_INPUT_USD_PER_MILLION || (sol ? 9 : rates?.[0]));
  const outputRate = Number(env.SYNC_OUTPUT_USD_PER_MILLION || (sol ? 15 : rates?.[1]));
  const context = sol ? 922_000 : rates ? 1_048_576 : Number(env.SYNC_CONTEXT_TOKENS);
  if (
    ![inputRate, outputRate].every((rate) => Number.isFinite(rate) && rate > 0) ||
    !Number.isSafeInteger(context) ||
    context < 16_384 ||
    context > 2_000_000
  ) {
    throw new Error(
      "Set positive input/output token prices and the provider's model context limit.",
    );
  }

  return {
    gemini,
    responses,
    model,
    url,
    inputRate,
    outputRate,
    context,
    outputLimit: Math.min(16_384, Math.floor(context / 2)),
    reservedOutput: gemini ? context : Math.min(16_384, Math.floor(context / 2)),
    path: gemini
      ? `/v1/models/${model}:streamGenerateContent?alt=sse`
      : responses
        ? "/v1/responses"
        : "/v1/chat/completions",
  };
}

export function upperBound(route) {
  if (route.gemini) return (route.context * Math.max(route.inputRate, route.outputRate)) / 1e6;
  return (route.context * route.inputRate + route.reservedOutput * route.outputRate) / 1e6;
}

function providerRequest(route, payload) {
  if (route.gemini) {
    const { contents, systemInstruction, tools, toolConfig, generationConfig } = payload;
    if (
      !Array.isArray(contents) ||
      tools?.some((tool) => Object.keys(tool).some((type) => type !== "functionDeclarations"))
    ) {
      throw new Error("Unsupported Gemini request.");
    }
    return {
      contents,
      systemInstruction,
      tools,
      toolConfig,
      generationConfig: {
        maxOutputTokens: route.outputLimit,
        thinkingConfig: generationConfig?.thinkingConfig,
      },
    };
  }
  const { model, tools, tool_choice } = payload;
  if (model !== route.model || tools?.some((tool) => tool.type !== "function")) {
    throw new Error("Unsupported model or tools.");
  }
  if (route.responses) {
    if (!Array.isArray(payload.input)) throw new Error("Unsupported Responses request.");
    return {
      model,
      input: payload.input,
      tools,
      tool_choice,
      reasoning: model === "gpt-6.2-sol" ? { effort: "medium" } : undefined,
      store: false,
      include: ["reasoning.encrypted_content"],
      service_tier: "default",
      max_output_tokens: route.outputLimit,
      stream: true,
    };
  }
  const { messages, reasoning_effort } = payload;
  if (!Array.isArray(messages)) {
    throw new Error("Unsupported Chat Completions request.");
  }
  const maxTokensField =
    route.url.hostname === "api.openai.com" ? "max_completion_tokens" : "max_tokens";
  return {
    model,
    messages,
    tools,
    tool_choice,
    reasoning_effort:
      route.model === "gpt-6.2-sol" && reasoning_effort === "none" ? "medium" : reasoning_effort,
    ...(route.url.hostname === "api.openai.com" ? { service_tier: "default" } : {}),
    stream: true,
    stream_options: { include_usage: true },
    [maxTokensField]: route.outputLimit,
  };
}

export function measuredCost(route, events) {
  let input;
  let output;
  for (const line of events.split("\n")) {
    if (!line.startsWith("data:") || line.trim() === "data: [DONE]") continue;
    const event = JSON.parse(line.slice(5));
    if (event.error || event.type === "error") return null;
    if (route.responses) {
      if (event.type === "response.failed" || event.type === "response.incomplete") return null;
      if (event.type !== "response.completed") continue;
      input = event.response?.usage?.input_tokens;
      output = event.response?.usage?.output_tokens;
    } else if (route.gemini && event.usageMetadata) {
      input = event.usageMetadata.promptTokenCount;
      output = event.usageMetadata.totalTokenCount - input;
    } else if (!route.gemini && event.usage) {
      input = event.usage.prompt_tokens;
      output = event.usage.completion_tokens;
    }
  }
  if (
    ![input, output].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    input > route.context ||
    output > route.reservedOutput ||
    (route.gemini && input + output > route.context)
  ) {
    return null;
  }
  return (input * route.inputRate + output * route.outputRate) / 1e6;
}

function providerDiagnostic(error) {
  // Provider messages can echo credentials and source text into public failure reports.
  const known = [
    "model_not_found",
    "insufficient_quota",
    "unsupported_parameter",
    "unsupported_value",
    "invalid_value",
    "invalid_api_key",
    "context_length_exceeded",
    "invalid_request_error",
    "rate_limit_exceeded",
    "invalid_function_parameters",
    "string_above_max_length",
    "organization_restricted",
    "access_denied",
    "billing_hard_limit_reached",
  ];
  const code = [error?.code, error?.type].find((value) => known.includes(value));
  const field =
    typeof error?.param === "string" &&
    /^(?:model|reasoning(?:\.effort)?|store|include|stream|max_output_tokens|max_completion_tokens|service_tier|tool_choice|(?:tools|input|messages)(?:\[\d{1,5}\](?:\.(?:function|name|description|parameters|content|type|role)){0,2})?)$/.test(
      error.param,
    )
      ? error.param
      : null;
  const details = [code, field].filter(Boolean).join(", ");
  return details ? ` (${details})` : "";
}

export function createProxy({ route, key, save, fetchUpstream = fetch, cap = CAP_USD }) {
  const reservation = upperBound(route);
  const state = { cap, estimated: 0, reserved: 0, failure: null };
  let unsettled = 0;
  save(state);

  return NodeHttp.createServer(async (req, res) => {
    const reject = (status, message) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message } }));
    };
    const stop = (message) => {
      state.failure ??= message;
      save(state);
    };
    if (req.method !== "POST" || req.url !== route.path)
      return reject(404, "Unknown inference route.");
    if (state.failure) return reject(400, state.failure);
    if (state.estimated + (unsettled + 1) * reservation > cap) {
      stop(
        `The next request could exceed the $${cap} per-run cap. It was not sent. The API account balance is unknown.`,
      );
      return reject(400, state.failure);
    }

    // A killed runner can leave a reservation open. Only reported token counts
    // move that request from the upper bound into the usage estimate.
    unsettled++;
    state.reserved = unsettled * reservation;
    save(state);
    let sent = false;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw new Error("Request too large");
        chunks.push(chunk);
      }
      const payload = providerRequest(route, JSON.parse(Buffer.concat(chunks)));
      sent = true;
      const upstream = await fetchUpstream(route.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(route.gemini ? { "x-goog-api-key": key } : { authorization: `Bearer ${key}` }),
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(300_000),
      });
      if (!upstream.ok || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
        const body = await upstream.json().catch(() => null);
        stop(
          `Inference provider returned HTTP ${upstream.status}${providerDiagnostic(body?.error)} without a usage stream. The API account balance is unknown.`,
        );
        return reject(400, state.failure);
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = [];
      for await (const chunk of upstream.body) {
        events.push(Buffer.from(chunk));
        res.write(chunk);
      }
      const amount = measuredCost(route, Buffer.concat(events).toString("utf8"));
      if (amount === null) {
        stop("The provider did not report usable token counts. Inference stopped.");
      } else {
        state.estimated += amount;
        state.reserved = --unsettled * reservation;
        save(state);
      }
      res.end();
    } catch {
      if (!sent) state.reserved = --unsettled * reservation;
      stop("Inference was interrupted or returned an unsupported response. Usage is unknown.");
      if (res.headersSent) res.destroy();
      else reject(400, state.failure);
    }
  });
}

async function main(dir) {
  const route = routeFor(process.env);
  const key = process.env.SYNC_API_KEY;
  if (!key) throw new Error("Add the SYNC_API_KEY Actions secret.");
  if (upperBound(route) > CAP_USD)
    throw new Error("The model cannot fit a request under the run cap.");
  const server = createProxy({
    route,
    key,
    save: (state) => NodeFS.writeFileSync(NodePath.join(dir, "budget.json"), JSON.stringify(state)),
  });
  server.listen(0, "127.0.0.1", () => {
    const config = {
      autoupdate: false,
      share: "disabled",
      enabled_providers: ["sync"],
      permission: { "*": "deny", read: "allow", glob: "allow", grep: "allow", edit: "allow" },
      provider: {
        sync: {
          npm: route.gemini
            ? "@ai-sdk/google"
            : route.responses
              ? "@ai-sdk/openai"
              : "@ai-sdk/openai-compatible",
          name: "Upstream sync",
          options: {
            baseURL: `http://127.0.0.1:${server.address().port}/v1`,
            apiKey: "local-proxy",
          },
          models: {
            [route.model]: {
              name: route.model,
              tool_call: true,
              limit: { context: route.context, output: route.outputLimit },
            },
          },
        },
      },
    };
    NodeFS.writeFileSync(NodePath.join(dir, "model"), route.model);
    NodeFS.writeFileSync(NodePath.join(dir, "agent-config.tmp"), JSON.stringify(config));
    NodeFS.renameSync(
      NodePath.join(dir, "agent-config.tmp"),
      NodePath.join(dir, "agent-config.json"),
    );
  });
}

if (
  process.argv[1] &&
  import.meta.url === NodeURL.pathToFileURL(NodeFS.realpathSync(process.argv[1])).href
) {
  await main(process.argv[2]);
}
