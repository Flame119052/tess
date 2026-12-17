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
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [] },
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

  it("with no homes, adds a provider only where its CLI is there or can be installed", () => {
    const qoder = ProviderDriverKind.make("qoder");
    const devin = ProviderDriverKind.make("devin");
    const workshopOpenCode: ProviderInstanceConfig = { driver: opencode };
    const writes = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({
          qoder: { driver: qoder, enabled: true },
          devin: { driver: devin, enabled: true },
          opencode: { driver: opencode, enabled: true },
        }),
        homeEnvironmentIds: [],
      },
      {
        environmentId: vps,
        instances: instances({ opencode: workshopOpenCode }),
        homeEnvironmentIds: [],
        runnableDrivers: new Set([devin]),
      },
      // Not known yet: nothing is added until the machine reports what it can run.
      {
        environmentId: omarchy,
        instances: instances({}),
        homeEnvironmentIds: [],
        runnableDrivers: null,
      },
    ]);

    expect(writes).toEqual([
      {
        environmentId: vps,
        instanceId: instance("devin"),
        instance: { driver: devin, enabled: true },
      },
    ]);
  });

  it("still adds a provider whose CLI is missing when a home will install it", () => {
    const devin = ProviderDriverKind.make("devin");
    expect(
      planProviderInstanceSync(
        [
          {
            environmentId: mac,
            instances: instances({ devin: { driver: devin, enabled: true } }),
            homeEnvironmentIds: [mac],
          },
          {
            environmentId: vps,
            instances: instances({}),
            homeEnvironmentIds: [mac],
            runnableDrivers: null,
          },
        ],
        undefined,
        { primaryHomeEnvironmentIds: [mac] },
      ),
    ).toEqual([
      {
        environmentId: vps,
        instanceId: instance("devin"),
        instance: { driver: devin, enabled: true },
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
          homeEnvironmentIds: [],
        },
        {
          environmentId: omarchy,
          instances: instances({ opencode: localOpenCode }),
          homeEnvironmentIds: [],
        },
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
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [],
        },
        {
          environmentId: omarchy,
          instances: instances({ claudeAgent: { driver: claudeAgent, enabled: false } }),
          homeEnvironmentIds: [],
        },
      ]),
    ).toEqual([]);
  });

  it("writes nothing once every machine agrees", () => {
    const agreed = instances({ claudeAgent: macClaude, codex: { driver: codex, enabled: true } });

    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: agreed, homeEnvironmentIds: [] },
        { environmentId: vps, instances: agreed, homeEnvironmentIds: [] },
      ]),
    ).toEqual([]);
  });

  it("leaves a provider alone when no machine has it switched on", () => {
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({}), homeEnvironmentIds: [] },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      ]),
    ).toEqual([]);
  });

  it("cannot be talked past a machine that has no permission to be written to", () => {
    const writes = planProviderInstanceSync(
      [
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [],
        },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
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
        homeEnvironmentIds: [],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      {
        environmentId: omarchy,
        instances: instances({ codex: { driver: codex, enabled: false } }),
        homeEnvironmentIds: [],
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
        homeEnvironmentIds: [],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
    ];
    const copied = applyWrites(before, planProviderInstanceSync(before));
    expect(copied[1]!.instances[instance("claudeAgent")]?.enabled).toBe(true);

    // The owner then switches it off where they chose it; that copy must not switch it back on.
    const after = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: { driver: claudeAgent, enabled: false } }),
        homeEnvironmentIds: [],
      },
      copied[1]!,
    ];
    expect(planProviderInstanceSync(after)).toEqual([]);
  });

  it("gives other machines a registry agent with the agent it runs", () => {
    const [write] = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({ acpRegistry_devin: macDevin }),
        homeEnvironmentIds: [],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
    ]);
    expect(write?.instance.config).toMatchObject({ agentId: "devin" });
    expect(write?.instance.config).not.toHaveProperty("distribution");
  });

  it("leaves removed instances gone when another machine still runs them", () => {
    const installed = instances({ acpRegistry_devin: macDevin, claude_work: macClaude });
    const initial = [
      { environmentId: mac, instances: installed, homeEnvironmentIds: [] },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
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
          homeEnvironmentIds: [],
        },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      ]),
    ).toEqual([]);
  });

  it("does not let a worker seed a configured fleet, but a home still seeds the worker", () => {
    const workerOnly = [
      { environmentId: mac, instances: instances({}), homeEnvironmentIds: [mac, vps] },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [mac, vps] },
      {
        environmentId: omarchy,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [mac, vps],
      },
    ];
    expect(planProviderInstanceSync(workerOnly)).toEqual([]);

    const homeSends = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [mac],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [mac] },
    ];
    expect(planProviderInstanceSync(homeSends)).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance(macClaude),
      },
    ]);
  });

  it("prefers the earliest home's copy when several homes hold the instance", () => {
    const writes = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({ claudeAgent: { ...macClaude, displayName: "Mac Claude" } }),
        homeEnvironmentIds: [vps, mac],
      },
      {
        environmentId: vps,
        instances: instances({ claudeAgent: { ...macClaude, displayName: "VPS Claude" } }),
        homeEnvironmentIds: [vps, mac],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [vps, mac] },
    ]);
    expect(writes).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance({ ...macClaude, displayName: "VPS Claude" }),
      },
    ]);
  });

  it("lets any machine seed in the legacy mesh when all rosters are empty", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: omarchy,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [],
        },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      ]),
    ).toHaveLength(1);
  });

  it("plans nothing while the primary's roster is unknown", () => {
    expect(
      planProviderInstanceSync(
        [
          {
            environmentId: mac,
            instances: instances({ claudeAgent: macClaude }),
            homeEnvironmentIds: [mac],
          },
          { environmentId: vps, instances: instances({}), homeEnvironmentIds: [mac] },
        ],
        undefined,
        { primaryHomeEnvironmentIds: null },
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
        homeEnvironmentIds: [],
      },
      {
        environmentId: vps,
        instances: instances({ claudeAgent: { ...macClaude, displayName: "VPS Claude" } }),
        homeEnvironmentIds: [],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [] },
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
          homeEnvironmentIds: [],
        },
        {
          environmentId: omarchy,
          instances: instances({ opencode: { driver: opencode, syncToLinkedMachines: false } }),
          homeEnvironmentIds: [],
        },
      ]),
    ).toEqual([]);
  });

  it("does not enable a local copy whose driver conflicts with the source identity", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ shared: { driver: codex, enabled: true } }),
          homeEnvironmentIds: [],
        },
        {
          environmentId: omarchy,
          instances: instances({ shared: { driver: opencode } }),
          homeEnvironmentIds: [],
        },
      ]),
    ).toEqual([]);
  });

  it("copies from the machine that set an agent up, not from an earlier copy with no agent", () => {
    const writes = planProviderInstanceSync([
      // A copy an older build wrote: switched on, but missing which agent to run.
      {
        environmentId: vps,
        instances: instances({ acpRegistry_devin: { driver: acpRegistry, enabled: true } }),
        homeEnvironmentIds: [],
      },
      {
        environmentId: mac,
        instances: instances({ acpRegistry_devin: macDevin }),
        homeEnvironmentIds: [],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [] },
    ]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.environmentId).toBe(omarchy);
    expect(writes[0]?.instance.config).toMatchObject({ agentId: "devin" });
  });

  it("keeps the legacy mesh when every roster is explicitly empty", () => {
    const writes = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [] },
    ]);
    expect(writes.map(({ environmentId }) => environmentId)).toEqual([vps, omarchy]);
  });

  it("does not treat an unknown roster as empty, alone or mixed with empty ones", () => {
    const source = {
      environmentId: mac,
      instances: instances({ claudeAgent: macClaude }),
      homeEnvironmentIds: [],
    };
    expect(
      planProviderInstanceSync([
        { ...source, homeEnvironmentIds: null },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: null },
      ]),
    ).toEqual([]);
    expect(
      planProviderInstanceSync([
        { ...source, homeEnvironmentIds: [] },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: null },
      ]),
    ).toEqual([]);
    expect(
      planProviderInstanceSync([
        { ...source, homeEnvironmentIds: null },
        { environmentId: vps, instances: instances({}), homeEnvironmentIds: [] },
      ]),
    ).toEqual([]);
  });

  it("seeds a known recipient from a known self-listed source, with no primary policy", () => {
    // The hosted shape: no primary roster at all, and a third machine whose roster is unknown
    // neither seeds nor receives, but does not block the known pair.
    const writes = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [mac],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [mac] },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: null },
    ]);
    expect(writes).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance(macClaude),
      },
    ]);
  });

  it("requires both rosters: unknown or omitted source, and unknown recipient, seed nothing", () => {
    const atOmarchy = {
      environmentId: omarchy,
      instances: instances({}),
      homeEnvironmentIds: [mac],
    };
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: null,
        },
        atOmarchy,
      ]),
    ).toEqual([]);
    // Omitted is unknown.
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
        atOmarchy,
      ]),
    ).toEqual([]);
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [mac],
        },
        { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: null },
      ]),
    ).toEqual([]);
  });

  it("treats omitted rosters as unknown everywhere, never legacy", () => {
    expect(
      planProviderInstanceSync([
        { environmentId: mac, instances: instances({ claudeAgent: macClaude }) },
        { environmentId: vps, instances: instances({}) },
      ]),
    ).toEqual([]);
  });

  it("never lets a worker seed, even when the recipient lists it", () => {
    // Omarchy knows a roster that does not list itself: it is a worker.
    expect(
      planProviderInstanceSync([
        {
          environmentId: omarchy,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [mac],
        },
        { environmentId: mac, instances: instances({}), homeEnvironmentIds: [mac, omarchy] },
      ]),
    ).toEqual([]);
  });

  it("never seeds a recipient that does not list the source", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: omarchy,
          instances: instances({}),
          homeEnvironmentIds: [omarchy, vps],
        },
      ]),
    ).toEqual([]);
  });

  it("follows the receiving machine's source order, ahead of fleet and primary order", () => {
    const writes = planProviderInstanceSync(
      [
        {
          environmentId: mac,
          instances: instances({
            claudeAgent: { ...macClaude, displayName: "Mac Claude" },
          }),
          homeEnvironmentIds: [mac, vps],
        },
        {
          environmentId: vps,
          instances: instances({
            claudeAgent: { ...macClaude, displayName: "VPS Claude" },
          }),
          homeEnvironmentIds: [vps, mac],
        },
        { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [vps, mac] },
      ],
      undefined,
      { primaryHomeEnvironmentIds: [mac, vps] },
    );
    expect(writes).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance({ ...macClaude, displayName: "VPS Claude" }),
      },
    ]);
  });

  it("respects a known non-empty primary roster over a pair that agrees without it", () => {
    const writes = planProviderInstanceSync(
      [
        {
          environmentId: mac,
          instances: instances({
            claudeAgent: { ...macClaude, displayName: "Mac Claude" },
          }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: vps,
          instances: instances({
            claudeAgent: { ...macClaude, displayName: "VPS Claude" },
          }),
          homeEnvironmentIds: [vps, mac],
        },
        { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [vps, mac] },
      ],
      undefined,
      { primaryHomeEnvironmentIds: [mac] },
    );
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((write) => write.instance.displayName === "Mac Claude")).toBe(true);
  });

  it("still honours both opt-outs in home mode", () => {
    // Sending end: the opted-out top preference is skipped for the next home.
    const sending = planProviderInstanceSync([
      {
        environmentId: mac,
        instances: instances({
          claudeAgent: { ...macClaude, displayName: "Mac Claude", syncToLinkedMachines: false },
        }),
        homeEnvironmentIds: [mac, vps],
      },
      {
        environmentId: vps,
        instances: instances({
          claudeAgent: { ...macClaude, displayName: "VPS Claude" },
        }),
        homeEnvironmentIds: [vps, mac],
      },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [mac, vps] },
    ]);
    expect(sending).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("claudeAgent"),
        instance: portableProviderInstance({ ...macClaude, displayName: "VPS Claude" }),
      },
    ]);

    // Receiving end: no home may switch on a copy kept off linked machines.
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: omarchy,
          instances: instances({
            claudeAgent: { driver: claudeAgent, syncToLinkedMachines: false },
          }),
          homeEnvironmentIds: [mac],
        },
      ]),
    ).toEqual([]);
  });

  it("keeps exact driver and ACP identity in home mode, falling through to a matching source", () => {
    const localOpenCode: ProviderInstanceConfig = { driver: opencode };
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ shared: { driver: codex, enabled: true } }),
          homeEnvironmentIds: [mac, vps],
        },
        {
          environmentId: vps,
          instances: instances({ shared: { driver: opencode, enabled: true } }),
          homeEnvironmentIds: [vps, mac],
        },
        {
          environmentId: omarchy,
          instances: instances({ shared: localOpenCode }),
          homeEnvironmentIds: [mac, vps],
        },
      ]),
    ).toEqual([
      {
        environmentId: omarchy,
        instanceId: instance("shared"),
        instance: { ...localOpenCode, enabled: true },
      },
    ]);

    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ acpRegistry_devin: macDevin }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: omarchy,
          instances: instances({
            acpRegistry_devin: {
              driver: acpRegistry,
              config: { agentId: "someone-else" },
            },
          }),
          homeEnvironmentIds: [mac],
        },
      ]),
    ).toEqual([]);
  });

  it("does not match an ACP copy when either side's agent id is missing", () => {
    // Recipient copy names no agent; the source names devin. No defined pair, no write.
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ acpRegistry_devin: macDevin }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: omarchy,
          instances: instances({
            acpRegistry_devin: {
              driver: acpRegistry,
              enabled: true,
              config: { commandPath: "/opt/devin" },
            },
          }),
          homeEnvironmentIds: [mac],
        },
      ]),
    ).toEqual([]);

    // Source copy names no agent, so it is not portable and cannot seed anyone.
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({
            acpRegistry_devin: { driver: acpRegistry, enabled: true },
          }),
          homeEnvironmentIds: [mac],
        },
        { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [mac] },
      ]),
    ).toEqual([]);
  });

  it("leaves a stale target's removed instance gone in home mode", () => {
    expect(
      planProviderInstanceSync([
        {
          environmentId: mac,
          instances: instances({ claudeAgent: macClaude }),
          homeEnvironmentIds: [mac],
        },
        {
          environmentId: omarchy,
          instances: instances({}),
          removedProviderInstanceIds: [instance("claudeAgent")],
          homeEnvironmentIds: [mac],
        },
      ]),
    ).toEqual([]);
  });

  it("plans the same writes twice and settles after one round in home mode", () => {
    const targets = [
      {
        environmentId: mac,
        instances: instances({ claudeAgent: macClaude }),
        homeEnvironmentIds: [mac],
      },
      { environmentId: vps, instances: instances({}), homeEnvironmentIds: [mac] },
      { environmentId: omarchy, instances: instances({}), homeEnvironmentIds: [mac, omarchy] },
    ];
    const writes = planProviderInstanceSync(targets);
    expect(writes).toHaveLength(2);
    expect(planProviderInstanceSync(targets)).toEqual(writes);
    expect(planProviderInstanceSync(applyWrites(targets, writes))).toEqual([]);
  });
});

function applyWrites<
  T extends { environmentId: EnvironmentId; instances: ProviderInstanceConfigMap },
>(
  targets: ReadonlyArray<T>,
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
