import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
it("retains per-machine weights on the coordinator, including explicit zero", () => {
  const machinePreferences = {
    enabled: true,
    localEnvironmentId: "desk",
    weights: { desk: 0, peer: 100 },
  };
  const patch = { loadGuard: { machinePreferences } };
  expect(decodeServerSettingsPatch(patch)).toEqual(patch);
  expect(decodeServerSettings(patch).loadGuard.machinePreferences).toEqual(machinePreferences);
  expect(() =>
    decodeServerSettings({
      loadGuard: { machinePreferences: { ...machinePreferences, weights: { peer: -1 } } },
    }),
  ).toThrow();
});
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("load guard settings", () => {
  it("loads a settings file written before the criteria had switches", () => {
    const settings = decodeServerSettings({
      loadGuard: {
        enabled: true,
        pauseAt: "elevated",
        startSpacingSeconds: 30,
        maxWaitMinutes: 10,
        cpuLoadElevatedRatio: 1.5,
        cpuLoadSevereRatio: 3,
        diskFreeElevatedGiB: 30,
        diskFreeSevereGiB: 12,
      },
    });
    expect(settings.loadGuard).toEqual({
      enabled: true,
      scope: "agentStarted",
      pauseAt: "elevated",
      startSpacingSeconds: 30,
      maxWaitMinutes: 10,
      memoryEnabled: true,
      memoryFreePercent: 10,
      cpuEnabled: true,
      // The severe ratios a tuned machine saved keep their meaning in the new fields.
      cpuLoadPerCore: 3,
      diskEnabled: true,
      diskFreeGiB: 12,
      helpersHere: "always",
      maxHelpers: 0,
    });
  });

  it("prefers a new threshold over the retired severe one it replaced", () => {
    const settings = decodeServerSettings({
      loadGuard: {
        cpuLoadSevereRatio: 9,
        cpuLoadPerCore: 2,
        diskFreeGiB: 40,
        diskFreeSevereGiB: 4,
      },
    });
    expect(settings.loadGuard.cpuLoadPerCore).toBe(2);
    expect(settings.loadGuard.diskFreeGiB).toBe(40);
  });

  it("defaults to holding only agent-started work, so your own turns always start", () => {
    expect(DEFAULT_SERVER_SETTINGS.loadGuard).toEqual({
      enabled: true,
      scope: "agentStarted",
      pauseAt: "severe",
      startSpacingSeconds: 45,
      maxWaitMinutes: 20,
      memoryEnabled: true,
      memoryFreePercent: 10,
      cpuEnabled: true,
      cpuLoadPerCore: 4,
      diskEnabled: true,
      diskFreeGiB: 8,
      helpersHere: "always",
      maxHelpers: 0,
    });
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("home environment enrollment", () => {
  it("keeps sign-in policy local to the receiving computer and protects every change", () => {
    expect(decodeServerSettings({}).providerSignInSource).toEqual({ mode: "linked" });
    for (const source of [
      { mode: "home", environmentId: "home-a" },
      { mode: "off" },
      { mode: "linked" },
    ]) {
      const patch = { providerSignInSource: source };
      expect(encodeServerSettings(decodeServerSettings(patch))).toMatchObject(patch);
      expect(decodeServerSettingsPatch(patch)).toEqual(patch);
      expect(requiredScopesForServerSettingsPatch(decodeServerSettingsPatch(patch))).toEqual([
        "settings:write",
        "providers:manage",
        "access:write",
      ]);
    }
    expect(() => decodeServerSettingsPatch({ providerSignInSource: { mode: "home" } })).toThrow();
    expect(() => decodeServerSettingsPatch({ providerSignInSource: { mode: "all" } })).toThrow();
  });

  it("defaults to the legacy mesh and reads back a configured fleet", () => {
    // An unconfigured install enrolls nobody and keeps legacy mesh behavior.
    expect(decodeServerSettings({}).homeEnvironmentIds).toEqual([]);
    expect(DEFAULT_SERVER_SETTINGS.homeEnvironmentIds).toEqual([]);

    const fleet = { homeEnvironmentIds: ["environment-laptop", "environment-server"] };
    expect(decodeServerSettings(fleet).homeEnvironmentIds).toEqual(fleet.homeEnvironmentIds);
    expect(encodeServerSettings(decodeServerSettings(fleet))).toMatchObject(fleet);
  });

  it("applies through a sparse patch and rejects duplicate enrollment", () => {
    const patch = { homeEnvironmentIds: ["environment-laptop", "environment-server"] };
    expect(decodeServerSettingsPatch(patch)).toEqual(patch);
    // Unset stays unset: a patch without the key does not enroll anyone.
    expect(decodeServerSettingsPatch({})).toEqual({});

    const duplicate = { homeEnvironmentIds: ["environment-laptop", "environment-laptop"] };
    expect(() => decodeServerSettingsPatch(duplicate)).toThrow();
    expect(() => decodeServerSettings(duplicate)).toThrow();
  });

  it("requires settings, access, and provider scopes to change enrollment", () => {
    const required = ["settings:write", "providers:manage", "access:write"];
    expect(
      requiredScopesForServerSettingsPatch(
        decodeServerSettingsPatch({ homeEnvironmentIds: ["environment-laptop"] }),
      ),
    ).toEqual(required);
    // Clearing enrollment counts too: it rewrites who may sync sign-ins here.
    expect(
      requiredScopesForServerSettingsPatch(decodeServerSettingsPatch({ homeEnvironmentIds: [] })),
    ).toEqual(required);
    expect(requiredScopesForServerSettingsPatch(decodeServerSettingsPatch({}))).toEqual([
      "settings:write",
    ]);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

describe("thread groups", () => {
  it("defaults off and applies through a sparse patch", () => {
    expect(decodeServerSettings({}).threadGroupsEnabled).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.threadGroupsEnabled).toBe(false);
    const patch = { threadGroupsEnabled: true };
    expect(decodeServerSettingsPatch(patch)).toEqual(patch);
    // Unset stays unset: a patch without the key leaves the stored value alone.
    expect(decodeServerSettingsPatch({})).toEqual({});
    expect(decodeServerSettings(patch).threadGroupsEnabled).toBe(true);
  });
});
