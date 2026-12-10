import { describe, expect, it } from "vite-plus/test";

import {
  friendlyMachineName,
  friendlyModelName,
  friendlyProviderName,
  friendlySpeechModelName,
  humanizeKey,
  looksGeneratedMachineName,
} from "./tessFriendly";

const labels = {
  mac: "Mac",
  windows: "Windows computer",
  linux: "Linux machine",
  server: "Server",
  box: "Cloud box",
  phone: "Phone or tablet",
  fallback: "Computer",
};

describe("humanizeKey", () => {
  it("turns machine keys into sentence case", () => {
    expect(humanizeKey("rolled_back")).toBe("Rolled back");
    expect(humanizeKey("answer_style")).toBe("Answer style");
    expect(humanizeKey("contextPolicy")).toBe("Context policy");
    expect(humanizeKey("scene-decision")).toBe("Scene decision");
  });
});

describe("friendlyModelName", () => {
  it("prefers the name the server sent", () => {
    expect(friendlyModelName("swe-2.1", [{ id: "swe-2.1", name: "SWE-2.1" }])).toBe("SWE-2.1");
  });

  it("formats the id when the server only echoes it", () => {
    expect(
      friendlyModelName("claude-haiku-5-5", [{ id: "claude-haiku-5-5", name: "claude-haiku-5-5" }]),
    ).toBe("Claude Haiku 5.5");
  });

  it("formats known families", () => {
    expect(friendlyModelName("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(friendlyModelName("gpt-6")).toBe("GPT-6");
    expect(friendlyModelName("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
  });

  it("drops the dashes from other ids", () => {
    expect(friendlyModelName("swe-2-1-medium")).toBe("Swe 2.1 Medium");
  });

  it("drops download namespaces and leaves unusual ids alone", () => {
    expect(friendlyModelName("mlx-community/Qwen3-4B")).toBe("Qwen3 4B");
    expect(friendlyModelName("terra")).toBe("terra");
  });
});

describe("friendlyProviderName", () => {
  it("uses a real display name and formats implementation ids", () => {
    expect(friendlyProviderName("codex", "Codex")).toBe("Codex");
    expect(friendlyProviderName("acpRegistry_devin")).toBe("Devin");
    expect(friendlyProviderName("acpRegistry_codex", "acpRegistry_codex")).toBe("Codex");
  });
});

describe("friendlySpeechModelName", () => {
  it("spaces concatenated and hyphenated speech model names", () => {
    expect(friendlySpeechModelName("Granite Speech 5.0 470M TurboCTC")).toBe(
      "Granite Speech 5.0 470M Turbo CTC",
    );
    expect(friendlySpeechModelName("MedASR")).toBe("Med ASR");
    expect(friendlySpeechModelName("Parakeet TDT-CTC 110M")).toBe("Parakeet TDT CTC 110M");
  });
});

describe("machine names", () => {
  it("flags generated labels and keeps real hostnames", () => {
    expect(looksGeneratedMachineName("grokbot-user-343841452", "x")).toBe(true);
    expect(looksGeneratedMachineName("codex-environment", "x")).toBe(true);
    expect(looksGeneratedMachineName("local-1", "local-1")).toBe(true);
    expect(looksGeneratedMachineName("Krish's iMac", "imac")).toBe(false);
    expect(looksGeneratedMachineName("omarchy-dell", "dell")).toBe(false);
  });

  it("falls back to the Tailscale name, then a plain kind", () => {
    const host = {
      hostId: "h1",
      label: "grokbot-user-343841452",
      kind: "linux" as const,
      platform: "linux" as const,
      tailscaleNodeId: "n1",
    };
    expect(friendlyMachineName(host, [{ nodeId: "n1", hostName: "Studio" }], labels)).toBe(
      "Studio",
    );
    expect(friendlyMachineName(host, [], labels)).toBe("Linux machine");
    expect(friendlyMachineName({ ...host, label: "Workstation" }, [], labels)).toBe("Workstation");
  });
});
