import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import { miniMaxCodeClient } from "./client.ts";

describe("MiniMax Code client discovery", () => {
  it("registers a first-party identity that supersedes both legacy registry ids", () => {
    expect(miniMaxCodeClient.driverKind).toBe(ProviderDriverKind.make("minimaxCode"));
    expect(miniMaxCodeClient.label).toBe("MiniMax Code");
    expect(miniMaxCodeClient.acpRegistryAgentIds).toEqual(["minimax-code", "minimax_code"]);
    expect(miniMaxCodeClient.hasDefaultInstance).toBe(false);
  });
});
