/**
 * Per provider: binaries proving install, credential locations, official installer, copy support.
 * Anything not a plain file (or named macOS Keychain item) rewritable at 0600 is sign-in-here.
 */

export type ProviderSyncInstaller =
  /** Tess's own managed runtime installer (Codex managed mode, Antigravity). */
  | { readonly kind: "tessManaged" }
  /** The ACP Registry installer Tess already uses for registry agents. */
  | { readonly kind: "acpRegistry" }
  /** An official install command, argv only — never a shell pipeline. */
  | { readonly kind: "command"; readonly argv: ReadonlyArray<string> }
  /** Tess's managed download installer wired per driver (Muse and Devin CLIs); others are never attempted. */
  | { readonly kind: "local" }
  /** No safe automatic install; the person installs it with the provider's own installer. */
  | { readonly kind: "manual"; readonly reason: string };

export interface ProviderSyncCredentialFile {
  /** File under the credential directory, posix separators. */
  readonly relativePath: string;
  /** Env var naming the credential directory itself; unset falls back under home. */
  readonly envDir?: string;
  /** Home-relative credential directory when `envDir` is unset. */
  readonly envDirFallback: string;
}

export interface ProviderSyncKeychainEntry {
  readonly service: string;
  /** "{username}" is replaced with the OS user's name. */
  readonly account: string;
  /** Where the same credential lives as a file on non-macOS machines. */
  readonly fileFallback?: ProviderSyncCredentialFile;
}

export interface ProviderSyncEntry {
  readonly driver: string;
  readonly binaries: ReadonlyArray<string>;
  /** Tess-owned install roots (relative to the T3 base dir) scanned for a binary. */
  readonly ownInstallDirs: ReadonlyArray<string>;
  readonly credentialFiles: ReadonlyArray<ProviderSyncCredentialFile>;
  readonly keychain: ReadonlyArray<ProviderSyncKeychainEntry>;
  /**
   * Tess secret-store credential binding (ProviderCredentialStore namespace);
   * the binding id is the provider instance id. No credential file exists.
   */
  readonly credentialStoreNamespace?: string;
  /**
   * Instance environment variables whose stored sensitive value is the sign-in. Only these
   * names travel; every other variable stays on its machine.
   */
  readonly secretEnvironment?: ReadonlyArray<string>;
  readonly installer: ProviderSyncInstaller;
  readonly support: "synced" | "sign-in-here";
  /** Why credentials cannot be copied, when support is sign-in-here. */
  readonly signInReason?: string;
  /** Rotation caveat Settings and the sync log keep honest. */
  readonly refreshNote?: string;
}

const ROTATING_REFRESH =
  "This provider rotates refresh tokens: syncing on change keeps machines converged, but two machines refreshing at once can revoke the shared token family.";

const PROVIDER_SYNC_MAP: Readonly<Record<string, ProviderSyncEntry>> = {
  codex: {
    driver: "codex",
    binaries: ["codex"],
    ownInstallDirs: ["tools/codex"],
    credentialFiles: [
      { envDir: "CODEX_HOME", envDirFallback: ".codex", relativePath: "auth.json" },
    ],
    keychain: [],
    installer: { kind: "command", argv: ["npm", "install", "-g", "@openai/codex"] },
    support: "synced",
    refreshNote: ROTATING_REFRESH,
  },
  claudeAgent: {
    driver: "claudeAgent",
    binaries: ["claude"],
    ownInstallDirs: [],
    credentialFiles: [
      { envDir: "CLAUDE_CONFIG_DIR", envDirFallback: ".claude", relativePath: ".credentials.json" },
    ],
    keychain: [
      {
        service: "Claude Code-credentials",
        account: "{username}",
        fileFallback: {
          envDir: "CLAUDE_CONFIG_DIR",
          envDirFallback: ".claude",
          relativePath: ".credentials.json",
        },
      },
    ],
    installer: { kind: "command", argv: ["npm", "install", "-g", "@anthropic-ai/claude-code"] },
    support: "synced",
    refreshNote: ROTATING_REFRESH,
  },
  // Grok Build: no CLI to install; the driver runs the SDK in-process and its
  // credential lives in Tess's secret store under the instance binding.
  cursor: {
    driver: "cursor",
    binaries: [],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    credentialStoreNamespace: "cursor",
    installer: {
      kind: "manual",
      reason: "Grok Build ships inside Tess; there is no CLI to install.",
    },
    support: "synced",
    refreshNote: ROTATING_REFRESH,
  },
  grok: {
    driver: "grok",
    binaries: ["grok"],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "manual", reason: "Install Grok Build with its official installer." },
    support: "sign-in-here",
    signInReason: "The legacy Grok driver is retired; sign in with Grok Build instead.",
  },
  opencode: {
    driver: "opencode",
    binaries: ["opencode"],
    ownInstallDirs: ["tools/opencode"],
    credentialFiles: [
      {
        envDir: "XDG_DATA_HOME",
        envDirFallback: ".local/share",
        relativePath: "opencode/auth.json",
      },
    ],
    keychain: [],
    installer: { kind: "command", argv: ["npm", "install", "-g", "opencode-ai"] },
    support: "synced",
  },
  opendesign: {
    driver: "opendesign",
    binaries: ["opencode"],
    ownInstallDirs: ["tools/opencode"],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "command", argv: ["npm", "install", "-g", "opencode-ai"] },
    support: "synced",
  },
  nexus: {
    driver: "nexus",
    binaries: ["opencode"],
    ownInstallDirs: ["tools/opencode"],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "command", argv: ["npm", "install", "-g", "opencode-ai"] },
    support: "sign-in-here",
    signInReason:
      "Nexus sign-in and the `nexus opencode` route live in the Nexus CLI's own store on this machine; Tess never copies or reads them.",
  },
  antigravity: {
    driver: "antigravity",
    binaries: ["agy", "antigravity"],
    ownInstallDirs: ["tools/antigravity-acp"],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "tessManaged" },
    support: "synced",
    refreshNote:
      "The Gemini API key setting syncs; Antigravity's profile OAuth tokens do not copy and still need a sign-in on each machine. " +
      ROTATING_REFRESH,
  },
  qoder: {
    driver: "qoder",
    binaries: ["qodercli"],
    // Tess's managed copy lives under tools/qoder/<version>/npm/bin.
    ownInstallDirs: ["tools/qoder"],
    // Only the instance's personal access token setting travels; a `qodercli login`
    // session is never read or copied.
    credentialFiles: [],
    keychain: [],
    secretEnvironment: ["QODER_PERSONAL_ACCESS_TOKEN"],
    installer: { kind: "command", argv: ["npm", "install", "-g", "@qoder-ai/qodercli"] },
    support: "synced",
    refreshNote:
      "Only the Qoder personal access token setting syncs. A qodercli login stays on the machine that made it.",
  },
  minimaxCode: {
    driver: "minimaxCode",
    binaries: ["mcode"],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "command", argv: ["npm", "install", "-g", "@minimax-ai/code"] },
    support: "sign-in-here",
    signInReason:
      "MiniMax Code keeps its account login and API keys in its own CLI configuration, so Tess installs mcode here but never copies a sign-in. Sign in on this machine with `mcode login` (or in provider settings), then refresh.",
  },
  kiro: {
    driver: "kiro",
    binaries: ["kiro-cli"],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    installer: {
      kind: "manual",
      reason: "Install Kiro CLI with its official installer; it updates itself.",
    },
    support: "sign-in-here",
    signInReason:
      "Kiro CLI keeps its login outside a file Tess can copy safely (env key or its own login store).",
  },
  pi: {
    driver: "pi",
    binaries: ["pi"],
    ownInstallDirs: [],
    credentialFiles: [
      { envDir: "PI_CODING_AGENT_DIR", envDirFallback: ".pi/agent", relativePath: "auth.json" },
    ],
    keychain: [],
    installer: {
      kind: "command",
      argv: ["npm", "install", "-g", "@earendil-works/pi-coding-agent"],
    },
    support: "synced",
  },
  muse: {
    driver: "muse",
    binaries: ["muse"],
    ownInstallDirs: ["tools/muse"],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "local" },
    support: "sign-in-here",
    signInReason: "Muse Code's login is held by its launcher, not a credential file Tess can copy.",
  },
  devin: {
    driver: "devin",
    binaries: ["devin", "devin-pool"],
    ownInstallDirs: ["tools/devin"],
    credentialFiles: [
      {
        envDir: "DEVIN_DATA_DIR",
        envDirFallback: ".local/share/devin",
        relativePath: "credentials.toml",
      },
    ],
    keychain: [],
    installer: { kind: "local" },
    support: "synced",
    refreshNote:
      "Devin rotates its session token; a stale copy can be rejected after another machine refreshes, so the newest file wins.",
  },
  mistral: {
    driver: "mistral",
    binaries: ["vibe-acp"],
    ownInstallDirs: ["tools/mistral-vibe"],
    credentialFiles: [{ envDir: "VIBE_HOME", envDirFallback: ".vibe", relativePath: ".env" }],
    keychain: [],
    installer: {
      kind: "command",
      argv: ["uv", "tool", "install", "--python", "3.14", "mistral-vibe"],
    },
    support: "synced",
  },
  fx: {
    driver: "fx",
    binaries: ["fx"],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    installer: {
      kind: "manual",
      reason: "Install fx with its official installer, then run fx login.",
    },
    support: "sign-in-here",
    signInReason:
      "fx login is checked with the fx CLI itself; there is no credential file Tess can copy.",
  },
  acpRegistry: {
    driver: "acpRegistry",
    binaries: [],
    ownInstallDirs: [],
    credentialFiles: [],
    keychain: [],
    installer: { kind: "acpRegistry" },
    support: "sign-in-here",
    signInReason: "Registry agents keep their own login; sign in on this machine.",
  },
};

/** Registry agents whose login is a plain file Tess has verified in code. */
const ACP_REGISTRY_AGENT_SYNC: Readonly<
  Record<
    string,
    {
      readonly binaries: ReadonlyArray<string>;
      readonly credentialFiles: ReadonlyArray<ProviderSyncCredentialFile>;
      readonly support: "synced" | "sign-in-here";
      readonly signInReason?: string;
    }
  >
> = {
  "glm-acp-agent": {
    binaries: ["glm-acp-agent"],
    credentialFiles: [
      {
        envDir: "XDG_CONFIG_HOME",
        envDirFallback: ".config",
        relativePath: "glm-acp-agent/credentials.json",
      },
    ],
    support: "synced",
  },
  "github-copilot-cli": {
    binaries: ["copilot"],
    credentialFiles: [],
    support: "sign-in-here",
    signInReason:
      "Copilot's sign-in is a device-flow token in the OS keychain for this machine's GitHub session; sign in on this machine.",
  },
  copilot: {
    binaries: ["copilot"],
    credentialFiles: [],
    support: "sign-in-here",
    signInReason:
      "Copilot's sign-in is a device-flow token in the OS keychain for this machine's GitHub session; sign in on this machine.",
  },
};

/**
 * The sync entry for an instance. ACP Registry instances resolve through
 * their agent id, falling back to the generic registry entry.
 */
export const providerSyncEntryFor = (driver: string, acpAgentId?: string): ProviderSyncEntry => {
  const base = PROVIDER_SYNC_MAP[driver];
  if (base === undefined) {
    return {
      driver,
      binaries: [],
      ownInstallDirs: [],
      credentialFiles: [],
      keychain: [],
      installer: { kind: "manual", reason: "Install this provider with its official installer." },
      support: "sign-in-here",
      signInReason: "Tess does not know a credential file it can copy for this provider.",
    };
  }
  if (driver !== "acpRegistry" || acpAgentId === undefined) return base;
  const agent = ACP_REGISTRY_AGENT_SYNC[acpAgentId];
  if (agent === undefined) return base;
  return {
    ...base,
    binaries: agent.binaries,
    credentialFiles: agent.credentialFiles,
    support: agent.support,
    ...(agent.signInReason === undefined ? {} : { signInReason: agent.signInReason }),
  };
};
