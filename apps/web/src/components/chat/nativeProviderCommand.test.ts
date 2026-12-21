import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { miniMaxAdvisors, nativeProviderCommand } from "./nativeProviderCommand";

const mini = {
  provider: "minimaxCode" as const,
  instance: { driver: ProviderDriverKind.make("minimaxCode"), config: { region: "cn" } },
  model: "minimax/worker#quick",
  models: [{ slug: "minimax/worker#quick" }, { slug: "minimax/critic" }, { slug: "third/critic" }],
  advisor: "minimax/critic",
  action: "session",
  ptc: true,
  lightweight: false,
};
const nexus = {
  ...mini,
  provider: "nexus" as const,
  instance: { driver: ProviderDriverKind.make("nexus") },
  model: "nexus-fireworks/any/nested-model",
  models: [{ slug: "nexus-fireworks/any/nested-model" }],
  action: "model",
};
describe("native provider launch", () => {
  it("limits advisor choices to distinct discovered MiniMax models and keeps the worker variant", () => {
    expect(
      miniMaxAdvisors([
        ...mini.models,
        { slug: "minimax/worker#other" },
        { slug: "minimax/new", isCustom: true },
      ]),
    ).toEqual(["minimax/worker", "minimax/critic"]);
    expect(nativeProviderCommand(mini)).toBe(
      "env -u MCODE_PROVIDER_API_KEY -u MINIMAX_API_KEY -u MINIMAX_TOKEN_PLAN_KEY MAVIS_REGION=cn mcode --model minimax/worker#quick --advisor minimax/critic --ptc",
    );
    expect(
      nativeProviderCommand({ ...mini, advisor: "off", lightweight: true, ptc: false }),
    ).toContain("--advisor off --mode lightweight");
  });
  it("rejects stale and foreign selections, custom profiles, hidden binaries and shell metacharacters", () => {
    for (const model of [
      "minimax/not-listed",
      "third/critic",
      "minimax/quoted;echo",
      "minimax/a\nfoo",
      "minimax/$(x)",
    ]) {
      const models =
        model === "minimax/not-listed" ? mini.models : [...mini.models, { slug: model }];
      expect(nativeProviderCommand({ ...mini, models, model })).toBeNull();
      expect(nativeProviderCommand({ ...mini, models, advisor: model })).toBeNull();
    }
    for (const instance of [
      undefined,
      nexus.instance,
      { ...mini.instance, enabled: false },
      { ...mini.instance, config: { enabled: false } },
      { ...mini.instance, config: { binaryPath: "/another/bin/mcode" } },
      { ...mini.instance, environment: [{ name: "HOME", value: "/profile", sensitive: false }] },
    ]) {
      expect(nativeProviderCommand({ ...mini, instance })).toBeNull();
    }
  });
  it("accepts only listed Nexus models and leaves restoring settings independent of discovery", () => {
    expect(
      nativeProviderCommand({
        ...nexus,
        instance: { ...nexus.instance, config: { binaryPath: "/opt/bin/opencode" } },
      }),
    ).toContain("nexus opencode --model any/nested-model");
    expect(nativeProviderCommand(nexus)).toContain("nexus opencode --model any/nested-model");
    expect(nativeProviderCommand({ ...nexus, models: [] })).toBeNull();
    for (const model of [
      "opencode/alien",
      "nexus-fireworks/--azure",
      "nexus-fireworks/x --azure",
      "nexus-fireworks/x;echo",
      "nexus-fireworks/",
    ]) {
      expect(nativeProviderCommand({ ...nexus, model, models: [{ slug: model }] })).toBeNull();
    }
    expect(nativeProviderCommand({ ...nexus, models: [], action: "off" })).toContain(
      "nexus opencode off",
    );
    expect(nativeProviderCommand({ ...nexus, models: [], action: "status" })).toContain(
      "nexus opencode status",
    );
    expect(nativeProviderCommand({ ...nexus, action: "session" })).toBeNull();
  });
});
