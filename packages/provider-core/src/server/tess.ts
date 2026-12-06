import * as Stream from "effect/Stream";

/** The small tool manifest a voice session may use; coding-agent tools never appear here. */
export interface ProviderTessTool {
  readonly name: string;
  readonly description: string;
}

/** Provider-neutral MCP server configuration Tess asks an official provider session to attach. */
export type ProviderTessMcpServer =
  | {
      readonly name: string;
      readonly transport: "stdio";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>>;
      readonly enabledTools: ReadonlyArray<string>;
    }
  | {
      readonly name: string;
      readonly transport: "http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly enabledTools: ReadonlyArray<string>;
    };

export interface ProviderTessSessionRequest {
  readonly sessionId: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly tools: ReadonlyArray<ProviderTessTool>;
  readonly mcpServers?: ReadonlyArray<ProviderTessMcpServer>;
}

export type ProviderTessModelStreamChunk =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
    }
  | { readonly type: "finish"; readonly finishReason: string | null };

/**
 * One provider-owned warm Tess session. Errors stay provider-local; the Tess adapter wraps them
 * in its public typed error rather than letting a driver-specific type cross the boundary.
 */
export interface ProviderTessSession {
  readonly stream: (input: {
    readonly text: string;
  }) => Stream.Stream<ProviderTessModelStreamChunk, Error>;
  readonly close: import("effect/Effect").Effect<void, Error>;
}

/** A provider driver's voice-turn capability. Absent means Tess is unsupported, never emulated. */
export interface ProviderTessCapability {
  readonly openSession: (
    input: ProviderTessSessionRequest,
  ) => import("effect/Effect").Effect<ProviderTessSession, Error>;
}

const TESS_TOOL_CALL_START = "<tess_tool_call>";
const TESS_TOOL_CALL_END = "</tess_tool_call>";

export const TESS_TEXT_TOOL_PROTOCOL = `When one of the listed Tess tools is needed, output exactly one tool call in this form and nothing else around it:
<tess_tool_call>{"name":"tool_name","arguments":{}}</tess_tool_call>
Use a tool only when it is needed. Do not write the call in a code fence. After Tess returns the tool result as the next user message, answer in plain spoken language. Never use built-in coding, shell, or file tools for Tess. Tess-owned MCP connector tools may be used when they are attached and relevant.`;

export interface TextProtocolState {
  readonly pending: string;
  readonly inToolCall: boolean;
  readonly toolIndex: number;
}

export const initialTessTextToolProtocolState: TextProtocolState = {
  pending: "",
  inToolCall: false,
  toolIndex: 0,
};

function partialTokenSuffix(text: string, token: string): number {
  const maximum = Math.min(text.length, token.length - 1);
  for (let length = maximum; length > 0; length -= 1) {
    if (text.endsWith(token.slice(0, length))) return length;
  }
  return 0;
}

function parseToolCall(
  body: string,
): { readonly name: string; readonly argumentsJson: string } | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim().length === 0) return null;
    const args =
      typeof record.arguments === "object" &&
      record.arguments !== null &&
      !Array.isArray(record.arguments)
        ? record.arguments
        : {};
    return { name: record.name, argumentsJson: JSON.stringify(args) };
  } catch {
    return null;
  }
}

/** Incrementally converts marked-up assistant text into Tess's structured model chunks. */
export function feedTessTextToolProtocol(
  state: TextProtocolState,
  text: string,
): readonly [TextProtocolState, ReadonlyArray<ProviderTessModelStreamChunk>] {
  let pending = state.pending + text;
  let inToolCall = state.inToolCall;
  let toolIndex = state.toolIndex;
  const chunks: ProviderTessModelStreamChunk[] = [];

  for (;;) {
    if (!inToolCall) {
      const start = pending.indexOf(TESS_TOOL_CALL_START);
      if (start >= 0) {
        const before = pending.slice(0, start);
        if (before.length > 0) chunks.push({ type: "text_delta", text: before });
        pending = pending.slice(start + TESS_TOOL_CALL_START.length);
        inToolCall = true;
        continue;
      }
      const held = partialTokenSuffix(pending, TESS_TOOL_CALL_START);
      const emitLength = pending.length - held;
      if (emitLength > 0) {
        chunks.push({ type: "text_delta", text: pending.slice(0, emitLength) });
        pending = pending.slice(emitLength);
      }
      break;
    }

    const end = pending.indexOf(TESS_TOOL_CALL_END);
    if (end < 0) break;
    const body = pending.slice(0, end).trim();
    pending = pending.slice(end + TESS_TOOL_CALL_END.length);
    inToolCall = false;
    const parsed = parseToolCall(body);
    if (parsed === null) {
      chunks.push({
        type: "text_delta",
        text: `${TESS_TOOL_CALL_START}${body}${TESS_TOOL_CALL_END}`,
      });
      continue;
    }
    const id = `tess_tool_${toolIndex + 1}`;
    chunks.push({ type: "tool_call_delta", index: 0, id, name: parsed.name });
    chunks.push({ type: "tool_call_delta", index: 0, argumentsDelta: parsed.argumentsJson });
    toolIndex += 1;
  }

  return [{ pending, inToolCall, toolIndex }, chunks] as const;
}

export function flushTessTextToolProtocol(
  state: TextProtocolState,
): ReadonlyArray<ProviderTessModelStreamChunk> {
  if (state.pending.length === 0) return [];
  const text = state.inToolCall ? `${TESS_TOOL_CALL_START}${state.pending}` : state.pending;
  return [{ type: "text_delta", text }];
}

/** Speech text from providers that cannot expose Tess tools natively becomes structured calls here. */
export function streamTessTextToolProtocol<E>(
  source: Stream.Stream<string, E>,
): Stream.Stream<ProviderTessModelStreamChunk, E> {
  return source.pipe(
    Stream.mapAccum(() => initialTessTextToolProtocolState, feedTessTextToolProtocol, {
      onHalt: flushTessTextToolProtocol,
    }),
  );
}
