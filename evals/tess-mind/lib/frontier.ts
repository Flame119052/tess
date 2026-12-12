// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- synchronous local eval code runs outside Effect.
// Frontier models on the owner's own subscriptions, for public benchmark data only: GPT-6.1 Terra
// through `codex exec`, Gemini Neon through Antigravity's `agy`, Claude Haiku through `claude -p`,
// and SWE-2.1 through Devin's ACP server. Each runs in an empty directory with no tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ChatMessage } from "./model.ts";

export interface FrontierReply {
  readonly text: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

const WORK = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-frontier-"));
const EMPTY = NodePath.join(WORK, "cwd");
NodeFS.mkdirSync(EMPTY, { recursive: true });
process.once("exit", () => NodeFS.rmSync(WORK, { recursive: true, force: true }));

const transcript = (messages: readonly ChatMessage[]) => {
  const turns = messages.filter((m) => m.role !== "system");
  if (turns.length === 1) return turns[0]!.content;
  return turns.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");
};
const systemOf = (messages: readonly ChatMessage[]) =>
  messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

export function codexChat(model: string, messages: readonly ChatMessage[]): Promise<FrontierReply> {
  const system =
    `${systemOf(messages) || "You are a helpful assistant."}\n\n` +
    "Answer directly in text. Do not run commands, read files or use any tool.";
  const instructions = NodePath.join(
    WORK,
    `${NodeCrypto.createHash("sha1").update(system).digest("hex")}.md`,
  );
  if (!NodeFS.existsSync(instructions)) NodeFS.writeFileSync(instructions, system);
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      "codex",
      [
        "exec",
        "-m",
        model,
        "-s",
        "read-only",
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-rules",
        "--ignore-user-config",
        "-c",
        `model_instructions_file=${instructions}`,
        "--json",
        "-C",
        EMPTY,
        "-",
      ],
      { cwd: EMPTY, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 300_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      let text = "";
      let promptTokens = 0;
      let completionTokens = 0;
      for (const line of out.split("\n")) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line) as {
          type: string;
          item?: { type: string; text?: string };
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            reasoning_output_tokens?: number;
          };
          message?: string;
        };
        if (event.type === "item.completed" && event.item?.type === "agent_message")
          text = event.item.text ?? "";
        if (event.type === "turn.completed") {
          promptTokens += event.usage?.input_tokens ?? 0;
          completionTokens +=
            (event.usage?.output_tokens ?? 0) + (event.usage?.reasoning_output_tokens ?? 0);
        }
      }
      if (!text) reject(new Error(`codex exited ${code}: ${(err || out).slice(-400)}`));
      else resolve({ text, promptTokens, completionTokens });
    });
    child.stdin.end(transcript(messages));
  });
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** One Devin ACP process per eval run; each call gets a fresh session so judgements never share state. */
class DevinAcp {
  readonly #child: NodeChildProcess.ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, Pending>();
  readonly #text = new Map<string, string>();
  #id = 0;
  #buffer = "";
  constructor() {
    this.#child = NodeChildProcess.spawn(`${NodeOS.homedir()}/.local/bin/devin-pool`, ["acp"], {
      cwd: EMPTY,
      env: { ...process.env, RUST_LOG: "error" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child.stderr.resume();
    this.#child.stdout.on("data", (d: Buffer) => this.#read(d.toString()));
    this.#child.unref();
  }
  #read(chunk: string) {
    this.#buffer += chunk;
    let i: number;
    while ((i = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, i).trim();
      this.#buffer = this.#buffer.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: {
          sessionId?: string;
          update?: { sessionUpdate: string; content?: { text?: string } };
        };
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.method === undefined && msg.id !== undefined) {
        const waiter = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        if (msg.error) waiter?.reject(new Error(msg.error.message ?? "ACP error"));
        else waiter?.resolve(msg.result);
      } else if (msg.method === "session/update") {
        const u = msg.params?.update;
        const sid = msg.params?.sessionId ?? "";
        if (u?.sessionUpdate === "agent_message_chunk")
          this.#text.set(sid, (this.#text.get(sid) ?? "") + (u.content?.text ?? ""));
      } else if (msg.id !== undefined) {
        // Permission and other agent requests: a judge never needs a tool, so every one is declined.
        this.#child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } })}\n`,
        );
      }
    }
  }
  call(method: string, params: unknown): Promise<unknown> {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  #ready: Promise<unknown> | undefined;
  async prompt(model: string, thought: string, text: string): Promise<FrontierReply> {
    this.#ready ??= this.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await this.#ready;
    const session = (await this.call("session/new", { cwd: EMPTY, mcpServers: [] })) as {
      sessionId: string;
    };
    const sessionId = session.sessionId;
    for (const [configId, value] of [
      ["mode", "ask"],
      ["model", model],
      ["thought_level", thought],
    ] as const)
      await this.call("session/set_config_option", { sessionId, configId, value });
    const result = (await this.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    })) as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } };
    const reply = this.#text.get(sessionId) ?? "";
    this.#text.delete(sessionId);
    return {
      text: reply.trim(),
      promptTokens: result.usage?.inputTokens ?? Math.ceil(text.length / 4),
      completionTokens: result.usage?.outputTokens ?? Math.ceil(reply.length / 4),
    };
  }
  close() {
    this.#child.kill("SIGTERM");
  }
}

let devin: DevinAcp | undefined;
export function devinChat(
  model: string,
  thought: string,
  messages: readonly ChatMessage[],
): Promise<FrontierReply> {
  devin ??= new DevinAcp();
  const system = systemOf(messages);
  return devin.prompt(
    model,
    thought,
    `${system ? `${system}\n\n` : ""}${transcript(messages)}\n\nAnswer directly in text; use no tools.`,
  );
}
function run(command: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: EMPTY,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 300_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${command} exited ${code}: ${(err || out).slice(-400)}`));
    });
    child.stdin.end(input);
  });
}

/** Antigravity in plan mode inside a sandbox: print mode cannot approve a tool, so none runs. */
export async function agyChat(
  model: string,
  messages: readonly ChatMessage[],
): Promise<FrontierReply> {
  const system = systemOf(messages);
  const prompt = `${system ? `${system}\n\n` : ""}${transcript(messages)}\n\nAnswer directly in text; use no tools.`;
  const out = await run(
    "agy",
    ["-p", prompt, "--model", model, "--output-format", "json", "--mode", "plan", "--sandbox"],
    "",
  );
  const json = JSON.parse(out.slice(out.indexOf("{"))) as {
    status?: string;
    response?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  if (json.status !== "SUCCESS" || !json.response) throw new Error(`agy: ${out.slice(-400)}`);
  return {
    text: json.response.trim(),
    promptTokens: json.usage?.input_tokens ?? 0,
    completionTokens: json.usage?.output_tokens ?? 0,
  };
}

export async function claudeChat(
  model: string,
  messages: readonly ChatMessage[],
): Promise<FrontierReply> {
  const out = await run(
    "claude",
    [
      "-p",
      "--model",
      model,
      "--system-prompt",
      systemOf(messages) || "You are a helpful assistant.",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--output-format",
      "json",
    ],
    transcript(messages),
  );
  const json = JSON.parse(out) as {
    is_error?: boolean;
    result?: string;
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      output_tokens?: number;
    };
  };
  if (json.is_error || !json.result) throw new Error(`claude: ${(json.result ?? out).slice(-300)}`);
  const u = json.usage ?? {};
  return {
    text: json.result.trim(),
    promptTokens:
      (u.input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0),
    completionTokens: u.output_tokens ?? 0,
  };
}

export const closeFrontier = () => devin?.close();

/** OpenCode's `run` in an empty folder, for free hosted judges (e.g. NVIDIA's GLM flash). */
export async function opencodeChat(
  model: string,
  messages: readonly ChatMessage[],
): Promise<FrontierReply> {
  const system = systemOf(messages);
  const prompt =
    `${system ? `${system}\n\n` : ""}${transcript(messages)}\n\n` +
    "Answer directly in text. Do not run commands, read files or use any tool.";
  const out = await run(
    "opencode",
    ["run", "-m", model, "--archived", "--format", "json", prompt],
    "",
  );
  let text = "";
  let promptTokens = 0;
  let completionTokens = 0;
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line) as {
      type?: string;
      error?: { message?: string };
      part?: { type?: string; text?: string; tokens?: { input?: number; output?: number } };
    };
    if (event.type === "error") throw new Error(`opencode: ${event.error?.message ?? line}`);
    if (event.part?.type === "text" && event.part.text) text += event.part.text;
    if (event.part?.tokens) {
      promptTokens += event.part.tokens.input ?? 0;
      completionTokens += event.part.tokens.output ?? 0;
    }
  }
  if (!text.trim()) throw new Error("opencode: empty reply");
  return { text: text.trim(), promptTokens, completionTokens };
}
