import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { parseVibePlanUsage, readVibePlanText, vibePlanResetAt } from "./vibePlanUsage.ts";

// The reply this Mac's Vibe 3.2.1 sends for `/usage` when signed in to Le Chat.
const REAL_REPLY = "Vibe plan: 86% used, resets on 1 Jan 2027.";

describe("Vibe plan usage", () => {
  it("reads the percentage and reset date Vibe answers with", () => {
    expect(parseVibePlanUsage(REAL_REPLY)).toEqual({
      usedPercent: 86,
      resetsAt: "2027-01-01T00:00:00.000Z",
    });
    expect(parseVibePlanUsage("Vibe plan: 0% used, resets on 5 January 2027.")).toEqual({
      usedPercent: 0,
      resetsAt: "2027-01-05T00:00:00.000Z",
    });
    expect(parseVibePlanUsage("Vibe plan: 12.5% used, resets on Jan 5, 2027.")).toEqual({
      usedPercent: 12.5,
      resetsAt: "2027-01-05T00:00:00.000Z",
    });
    expect(parseVibePlanUsage("Vibe plan: 42% used, resets on 2027-03-01T12:30:00Z.")).toEqual({
      usedPercent: 42,
      resetsAt: "2027-03-01T12:30:00.000Z",
    });
    expect(parseVibePlanUsage("Vibe plan: 42%, resets at 2027-03-01.")).toEqual({
      usedPercent: 42,
      resetsAt: "2027-03-01T00:00:00.000Z",
    });
  });

  it("keeps the plan's percentage ahead of a pay-as-you-go sentence", () => {
    expect(
      parseVibePlanUsage(
        "Vibe plan: 86% used, resets on 1 Jan 2027. Pay-as-you-go is on: usage past 100% is billed.",
      ),
    ).toEqual({ usedPercent: 86, resetsAt: "2027-01-01T00:00:00.000Z" });
    expect(parseVibePlanUsage("Vibe plan: 100% used, resets on 1 Jan 2027.")).toEqual({
      usedPercent: 100,
      resetsAt: "2027-01-01T00:00:00.000Z",
    });
    expect(parseVibePlanUsage("Vibe plan: 150% used.")?.usedPercent).toBe(100);
  });

  it("reports a missing reset date rather than inventing one", () => {
    expect(
      parseVibePlanUsage("Vibe plan: 100% used. Vibe Code is paused until it resets."),
    ).toEqual({ usedPercent: 100 });
    expect(parseVibePlanUsage("Vibe plan: 12% used, resets on 31 Feb 2027.")).toEqual({
      usedPercent: 12,
    });
    expect(vibePlanResetAt("Vibe plan: 12% used, resets on 3 Mar 2027.")).toBe(
      "2027-03-03T00:00:00.000Z",
    );
    expect(vibePlanResetAt("Vibe plan: 12% used.")).toBeUndefined();
  });

  it("reports nothing for the replies Vibe sends when it has no plan to show", () => {
    for (const text of [
      "Sign in to Mistral to see your Vibe plan usage.",
      "No Vibe plan usage to show. It needs a Vibe plan and a Mistral model.",
      "Your API key is billed per use, so there is no Vibe plan usage to show.",
      "Codestral keys have no Vibe plan usage to show.",
      "Vibe plan usage only counts Mistral models. Switch to a Mistral model to see it.",
      "Couldn't read your Team plan usage. Your admin can see it.",
      "Couldn't read your Vibe plan usage. Try again in a moment.",
      "",
    ]) {
      expect(parseVibePlanUsage(text)).toBeUndefined();
    }
  });
});

interface FakeAgentOptions {
  readonly directory: string;
  readonly reply?: string;
  readonly answerPrompt?: boolean;
}

/** Answers the ACP exchange the way Vibe does, and records its pid so a test can see it die. */
const fakeAgentSource = ({
  directory,
  reply,
  answerPrompt = true,
}: FakeAgentOptions) => `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
writeFileSync(${JSON.stringify(`${directory}/pid`)}, String(process.pid));
process.stdin.on("end", () => {});
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "probe-session" } });
  } else if (method === "session/prompt") {
    if (!${answerPrompt}) return;
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ${JSON.stringify(reply ?? "")} },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, result: {} });
  }
});
`;

const writeAgent = (options: FakeAgentOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agent = path.join(options.directory, "vibe-acp");
    yield* fileSystem.writeFileString(agent, fakeAgentSource(options));
    yield* fileSystem.chmod(agent, 0o755);
    return agent;
  });

/** The probe as the driver runs it, with the platform and architecture this host reports. */
const probeInput = (binaryPath: string, timeout?: "2 seconds") => ({
  binaryPath,
  env: process.env,
  platform: HostProcess.Platform.defaultValue(),
  arch: HostProcess.Architecture.defaultValue(),
  ...(timeout === undefined ? {} : { timeout }),
});

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

describe("Vibe plan probe", () => {
  it.live.skipIf(windowsHost)("reads the reply over the ACP exchange", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "vibe-plan-" });
      const agent = yield* writeAgent({ directory, reply: REAL_REPLY });
      const text = yield* readVibePlanText(probeInput(agent));
      expect(text).toBe(REAL_REPLY);
      expect(parseVibePlanUsage(text ?? "")).toMatchObject({ usedPercent: 86 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)("gives up at its timeout and kills an agent that never answers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "vibe-plan-" });
      const agent = yield* writeAgent({ directory, answerPrompt: false });
      const text = yield* readVibePlanText(probeInput(agent, "2 seconds"));
      expect(text).toBeUndefined();
      // The exchange waits for the child's exit, so a live pid here would be a leaked agent.
      const pid = Number(yield* fileSystem.readFileString(path.join(directory, "pid")));
      expect(pid).toBeGreaterThan(0);
      expect(processAlive(pid)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)("reports nothing when the agent cannot be run at all", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(yield* readVibePlanText(probeInput(path.join("/nonexistent", "vibe-acp")))).toBe(
        undefined,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
