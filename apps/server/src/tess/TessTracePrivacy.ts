import type { TessTraceMessage, TessTurnTrace } from "@t3tools/contracts";
import { containsSecretLike, redact } from "@t3tools/tess-kernel";

export function scrubTessText(value: string) {
  const cleaned = redact(value);
  return containsSecretLike(cleaned) ? "[redacted]" : cleaned;
}

function scrubTessArguments(value: string) {
  const cleaned = scrubTessText(value);
  if (cleaned === value) return value;
  try {
    JSON.parse(cleaned);
    return cleaned;
  } catch {
    return JSON.stringify({ redacted: true });
  }
}

export function scrubTessMessage(message: TessTraceMessage): TessTraceMessage {
  if (message.role === "user") return { ...message, content: scrubTessText(message.content) };
  if (message.role === "tool")
    return {
      ...message,
      tool_call_id: scrubTessText(message.tool_call_id),
      content: scrubTessText(message.content),
      ...(message.name === undefined ? {} : { name: scrubTessText(message.name) }),
    };
  return {
    ...message,
    content: scrubTessText(message.content),
    ...(message.reasoning_content === undefined
      ? {}
      : { reasoning_content: scrubTessText(message.reasoning_content) }),
    ...(message.tool_calls === undefined
      ? {}
      : {
          tool_calls: message.tool_calls.map((call) => ({
            ...call,
            id: scrubTessText(call.id),
            function: {
              name: scrubTessText(call.function.name),
              arguments: scrubTessArguments(call.function.arguments),
            },
          })),
        }),
  };
}

export function scrubTessTrace(trace: TessTurnTrace): TessTurnTrace {
  return {
    ...trace,
    messages: trace.messages.map(scrubTessMessage),
    tools: trace.tools.map((tool) => ({
      ...tool,
      function: { name: scrubTessText(tool.function.name) },
    })),
    meta: {
      ...trace.meta,
      thread_id: scrubTessText(trace.meta.thread_id),
      title: scrubTessText(trace.meta.title),
      run_id: scrubTessText(trace.meta.run_id),
      provider_instance: scrubTessText(trace.meta.provider_instance),
      model: scrubTessText(trace.meta.model),
    },
  };
}
