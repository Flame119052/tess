import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { planProviderInstanceSync, portableProviderInstance } from "./sharedSettings.ts";

const mac = EnvironmentId.make("environment-mac");
const vps = EnvironmentId.make("environment-vps");
const omarchy = EnvironmentId.make("environment-omarchy");

const claudeAgent = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const opencode = ProviderDriverKind.make("opencode");
const acpRegistry = ProviderDriverKind.make("acpRegistry");
const instance = (id: string) => ProviderInstanceId.make(id);

const instances = (
  entries: Readonly<Record<string, ProviderInstanceConfig>>,
): ProviderInstanceConfigMap => {
  const map: Record<string, ProviderInstanceConfig> = {};
  for (const [id, config] of Object.entries(entries)) map[id] = config;
  return map as ProviderInstanceConfigMap;
};

// What the Mac's own settings hold: a binary path, a credential only it can read, and a proxy.
const macClaude: ProviderInstanceConfig = {
  driver: claudeAgent,
  displayName: "Claude (work)",
  accentColor: "#d97757",
  enabled: true,
  config: { binaryPath: "/Users/krishay/.claude/local/claude", homePath: "~/.claude" },
  environment: [
    { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
    { name: "HTTPS_PROXY", value: "http://localhost:1080", sensitive: false },
    { name: "OLLAMA_HOST", value: "box:11434", sensitive: false },
  ],
};

describe("portableProviderInstance", () => {
  it("keeps what names the instance and drops its paths and credentials", () => {
    expect(portableProviderInstance(macClaude)).toEqual({
      driver: claudeAgent,
      displayName: "Claude (work)",
      accentColor: "#d97757",
      enabled: true,
      environment: [{ name: "OLLAMA_HOST", value: "box:11434", sensitive: false }],
    });
  });

  it("drops a secret reference a machine cannot read", () => {
    const portable = portableProviderInstance({
      driver: codex,
      environment: [
        {
          name: "OPENAI_API_KEY",
          value: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
          sensitive: true,
        },
      ],
    });
    expect(portable?.environment).toBeUndefined();
  });

  it("adds the provider switched on, so a driver that defaults to off runs there too", () => {
    expect(portableProviderInstance({ driver: opencode })?.enabled).toBe(true);
  });

  it("never copies an instance kept off linked machines, so it cannot be a source", () => {
    expect(portableProviderInstance({ ...macClaude, syncToLinkedMachines: false })).toBeUndefined();
  });
});

// Devin from the ACP registry as the Mac set it up: its id, how the registry ships it, and a
// command path only the Mac has.
const macDevin: ProviderInstanceConfig = {
  driver: acpRegistry,
  enabled: true,
  config: {
    agentId: "devin",
    distribution: "binary",
    registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg",
    commandPath: "/Users/krishay/.local/bin/devin",
    customModels: [],
  },
};

describe("portableProviderInstance for ACP agents", () => {
  it("keeps the registry agent it runs and drops this machine's command path and platform build", () => {
    expect(portableProviderInstance(macDevin)).toEqual({
      driver: acpRegistry,
      enabled: true,
      config: {
        agentId: "devin",
        registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg",
      },
    });
  });

  it("cannot copy an agent that is only a command on this machine", () => {
    expect(
      portableProviderInstance({
        driver: acpRegistry,
        enabled: true,
        config: { source: "local", commandPath: "/opt/acp/bin/local-agent", agentId: "" },
      }),
    ).toBeUndefined();
  });
});

describe("planProviderInstanceSync", () => {
  it("adds a machine's instance to the machines that lack it", () => {
    const writes = planProviderInstanceSync([
      { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
      { environmentId: vps, instances: instances({}) },
      { environmentId: omarchy, instances: instances({}) },
    ]);

    expect(writes).toEqual([
      {
        environmentId: vps,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance(macClaude),
      },
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance(macClaude),
      },
    ]);
  });

  it("switches on a provider that is only off because its driver defaults to off", () => {
    const localOpenCode: ProviderInstanceConfig = {
      driver: opencode,
      config: { binaryPath: "/home/krishay/.local/bin/opencode" },
    };

    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ opencode: { driver: opencode, enabled: true } }),
        },
        { environmentId: omarchy, instances: instances({ opencode: localOpenCode }) },
      ]),
    ).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("opencode"),
        instance: { ...localOpenCode, enabled: true },
      },
    ]);
  });

  it("leaves a provider off where someone switched it off on purpose", () => {
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
        {
          environmentId: omarchy,
          instances: instances({ claudeAgent: { driver: claudeAgent, enabled: false } }),
        },
      ]),
    ).toEqual([]);
  });

  it("writes nothing once every machine agrees", () => {
    const agreed = instances({ claudeAgent: macClaude, codex: { driver: codex, enabled: true } });

    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: agreed },
        { environmentId: vps, instances: agreed },
      ]),
    ).toEqual([]);
  });

  it("leaves a provider alone when no machine has it switched on", () => {
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({}) },
        { environmentId: vps, instances: instances({}) },
      ]),
    ).toEqual([]);
  });

  it("cannot be talked past a machine that has no permission to be written to", () => {
    const writes = planProviderInstanceSync(
      [
        { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
        { environmentId: vps, instances: instances({}) },
      ],
      new Set([mac]),
    );

    expect(writes).toEqual([]);
  });

  it("settles after one round, so machines never keep writing to each other", () => {
    const targets = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude, codex: { driver: codex } }),
      },
      { environmentId: vps, instances: instances({}) },
      {
        environmentId: omarchy,
        instances: instances({ codex: { driver: codex, enabled: false } }),
      },
    ];
    const writes = planProviderInstanceSync(targets);
    expect(writes.length).toBeGreaterThan(0);
    expect(planProviderInstanceSync(applyWrites(targets, writes))).toEqual([]);
  });

  it("cannot switch a provider back on after its owner switches it off", () => {
    // The Mac switches a provider on, so the VPS receives a switched-on copy of it.
    const before = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: { driver: claudeAgent, enabled: true } }),
      },
      { environmentId: vps, instances: instances({}) },
    ];
    const copied = applyWrites(before, planProviderInstanceSync(before));
    expect(copied[1]!.instances[instance("claudeAgent")]?.enabled).toBe(true);

    // The owner then switches it off where they chose it; that copy must not switch it back on.
    const after = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: { driver: claudeAgent, enabled: false } }),
      },
      copied[1]!,
    ];
    expect(planProviderInstanceSync(after)).toEqual([]);
  });

  it("gives other machines a registry agent with the agent it runs", () => {
    const [write] = planProviderInstanceSync([
      { environmentId: mac, instances: instances({ acpRegistry_devin: macDevin }) },
      { environmentId: vps, instances: instances({}) },
    ]);
    expect(write?.instance.config).toMatchObject({ agentId: "devin" });
    expect(write?.instance.config).not.toHaveProperty("distribution");
  });

  it("leaves removed instances gone when another machine still runs them", () => {
    const installed = instances({ acpRegistry_devin: macDevin, claude_work: macClaude });
    const initial = [
      { environmentId: mac, instances: installed },
      { environmentId: vps, instances: instances({}) },
    ];
    const [owner, copy] = applyWrites(initial, planProviderInstanceSync(initial));
    const afterRemoval = {
      ...owner!,
      instances: instances({}),
      removedProviderInstanceIds: [instance("acpRegistry_devin"), instance("claude_work")],
    };
    expect(planProviderInstanceSync([afterRemoval, copy!])).toEqual([]);
  });

  it("does not hand a machine-only agent to the others", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({
            local_agent: { driver: acpRegistry, enabled: true, config: { source: "local" } },
          }),
        },
        { environmentId: vps, instances: instances({}) },
      ]),
    ).toEqual([]);
  });

  it("does not let a worker seed a configured fleet, but a home still seeds the worker", () => {
    const workerOnly = [
      { environmentId: mac, instances: instances({}) },
      { environmentId: vps, instances: instances({}) },
      { environmentId: omarchy, instances: instances({ claudeAgent: macClaude }) },
    ];
    expect(
      planProviderInstanceSync(workerOnly, undefined, { homeEnvironmentIds: [mac, vps] }),
    ).toEqual([]);

    const homeSends = [
      { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
      { environmentId: omarchy, instances: instances({}) },
    ];
    expect(planProviderInstanceSync(homeSends, undefined, { homeEnvironmentIds: [mac] })).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance(macClaude),
      },
    ]);
  });

  it("prefers the earliest home's copy when several homes hold the instance", () => {
    const writes = planProviderInstanceSync(
      [
        {
          environmentId: mac,
          instances: instances({ claudeAgent: { ...macClaude, displayName: "Mac Claude" } }),
        },
        {
          environmentId: vps,
          instances: instances({ claudeAgent: { ...macClaude, displayName: "VPS Claude" } }),
        },
        { environmentId: omarchy, instances: instances({}) },
      ],
      undefined,
      { homeEnvironmentIds: [vps, mac] },
    );
    expect(writes).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance({ ...macClaude, displayName: "VPS Claude" }),
      },
    ]);
  });

  it("keeps the legacy mesh when the authoritative roster is empty", () => {
    expect(
      planProviderInstanceSync(
        [
          { environmentId: omarchy, instances: instances({ claudeAgent: macClaude }) },
          { environmentId: vps, instances: instances({}) },
        ],
        undefined,
        { homeEnvironmentIds: [] },
      ),
    ).toHaveLength(1);
  });

  it("plans nothing while the primary's roster is unknown", () => {
    expect(
      planProviderInstanceSync(
        [
          { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
          { environmentId: vps, instances: instances({}) },
        ],
        undefined,
        { homeEnvironmentIds: null },
      ),
    ).toEqual([]);
  });

  it("lets another machine send an instance one machine opted out of sending", () => {
    const writes = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({
          claudeAgent: { ...macClaude, displayName: "Mac Claude", syncToLinkedMachines: false },
        }),
      },
      {
        environmentId: vps,
        instances: instances({ claudeAgent: { ...macClaude, displayName: "VPS Claude" } }),
      },
      { environmentId: omarchy, instances: instances({}) },
    ]);

    expect(writes).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance({ ...macClaude, displayName: "VPS Claude" }),
      },
    ]);
  });

  it("leaves an opted-out copy off on the machine that holds it", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ opencode: { driver: opencode, enabled: true } }),
        },
        {
          environmentId: omarchy,
          instances: instances({ opencode: { driver: opencode, syncToLinkedMachines: false } }),
        },
      ]),
    ).toEqual([]);
  });

  it("does not enable a local copy whose driver conflicts with the source identity", () => {
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({ shared: { driver: codex, enabled: true } }) },
        { environmentId: omarchy, instances: instances({ shared: { driver: opencode } }) },
      ]),
    ).toEqual([]);
  });

  it("copies from the machine that set an agent up, not from an earlier copy with no agent", () => {
    const writes = planProviderInstanceSync([
      // A copy an older build wrote: switched on, but missing which agent to run.
      {
        environmentId: vps,
        instances: instances({ acpRegistry_devin: { driver: acpRegistry, enabled: true } }),
      },
      { environmentId: mac, instances: instances({ acpRegistry_devin: macDevin }) },
      { environmentId: omarchy, instances: instances({}) },
    ]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.environmentId).toBe(omarchy);
    expect(writes[0]?.instance.config).toMatchObject({ agentId: "devin" });
  });
});

function applyWrites(
  targets: ReadonlyArray<{ environmentId: EnvironmentId; instances: ProviderInstanceConfigMap }>,
  writes: ReadonlyArray<{
    environmentId: EnvironmentId;
    instanceId: ProviderInstanceId;
    instance: ProviderInstanceConfig;
  }>,
) {
  return targets.map((target) => {
    const next: Record<string, ProviderInstanceConfig> = { ...target.instances };
    for (const write of writes) {
      if (write.environmentId === target.environmentId) next[write.instanceId] = write.instance;
    }
    return { ...target, instances: next as ProviderInstanceConfigMap };
  });
}
