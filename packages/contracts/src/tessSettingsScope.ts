import * as Schema from "effect/Schema";

export const TessSettingScope = Schema.Literals(["follows_tess", "per_environment"]);
export type TessSettingScope = typeof TessSettingScope.Type;

export const TessSettingSurface = Schema.Literals(["server", "client"]);
export type TessSettingSurface = typeof TessSettingSurface.Type;

export const TessSettingMachineOverride = Schema.Literals(["supported", "legacy", "not_supported"]);
export type TessSettingMachineOverride = typeof TessSettingMachineOverride.Type;

export interface TessSettingScopeEntry {
  readonly surface: TessSettingSurface;
  readonly key: string;
  readonly scope: TessSettingScope;
  readonly machineOverride: TessSettingMachineOverride;
  readonly reason: string;
}

const scoped = (
  surface: TessSettingSurface,
  scope: TessSettingScope,
  machineOverride: TessSettingMachineOverride,
  reason: string,
  keys: ReadonlyArray<string>,
): ReadonlyArray<TessSettingScopeEntry> =>
  keys.map((key) => ({ surface, key, scope, machineOverride, reason }));

const serverFollows = (
  machineOverride: TessSettingMachineOverride,
  reason: string,
  keys: ReadonlyArray<string>,
): ReadonlyArray<TessSettingScopeEntry> =>
  scoped("server", "follows_tess", machineOverride, reason, keys);

const serverLocal = (reason: string, keys: ReadonlyArray<string>) =>
  scoped("server", "per_environment", "not_supported", reason, keys);

const clientLocal = (reason: string, keys: ReadonlyArray<string>) =>
  scoped("client", "per_environment", "not_supported", reason, keys);

const clientFollows = (reason: string, keys: ReadonlyArray<string>) =>
  scoped("client", "follows_tess", "not_supported", reason, keys);

/**
 * The ownership boundary for every persisted setting. `follows_tess` means the value is part of
 * her portable personality or behavior; `per_environment` means the value describes the machine,
 * account, hardware, project, or local connection she happens to be using. Client entries marked
 * `follows_tess` are legacy browser copies whose live owner is the server-side Tess value.
 */
export const TESS_SETTING_SCOPE_ENTRIES: ReadonlyArray<TessSettingScopeEntry> = [
  ...serverFollows(
    "supported",
    "Her brain, provider choice, behavior limits, and proactive privacy policy belong to Tess; one machine may tune them only as an explicit override.",
    ["tessRuntime"],
  ),
  ...serverFollows(
    "not_supported",
    "The configured connector set moves with Tess; credentials move separately through encrypted handoff and cannot be machine-overridden.",
    ["tessConnectors"],
  ),
  ...serverFollows(
    "not_supported",
    "Settings replication and convergence markers must move with the settings they protect.",
    ["tessOwnerSettingsMigrationRevision", "tessSettingsReplayReceipts"],
  ),
  ...serverFollows(
    "supported",
    "Whether her coordinator is visible, how she listens, and whether she speaks are owner preferences for Tess that a machine may tune explicitly.",
    [
      "tessVoiceHudEnabled",
      "tessWakeWordEnabled",
      "tessWakeWordSensitivity",
      "tessAutoSpeakResponses",
      "tessFastRuntimeEnabled",
    ],
  ),
  ...serverFollows(
    "supported",
    "Her calibrated voice, default mind, wake behavior, voice engine, voice, rate, direction, and voice-memory policy are part of Tess; installed bytes and capacity stay local through machine overrides.",
    [
      "tessVoiceProfile",
      "tessModelSelection",
      "tessWakeModel",
      "ttsModelId",
      "ttsOutputTier",
      "ttsVoiceId",
      "ttsRate",
      "ttsDirectionEnabled",
      "ttsModelUnloadTimeout",
    ],
  ),

  ...serverLocal(
    "Model favorites are ordinary T3 preferences rather than Tess behavior; with no account-wide settings sync they stay on this environment.",
    ["favorites", "providerModelPreferences"],
  ),
  ...serverLocal(
    "Worktree layout, checkout, cleanup, branch naming, and repository lifecycle rules describe the machine that stores and runs the code.",
    [
      "worktreeCleanup",
      "storageCleanup",
      "worktreesDirectory",
      "fastWorktreeCheckout",
      "previousWorktreesDirectories",
      "newWorktreesStartFromOrigin",
      "worktreeSubmodules",
      "addProjectBaseDirectory",
      "ghqCloneLayout",
      "branchNamingMode",
      "branchNamePrefix",
      "branchNameInstructions",
      "removeAgentCreditsOnMerge",
    ],
  ),
  ...serverLocal(
    "Server lifecycle, update, streaming, sleep, compaction, and background-work policy belongs to the machine running the server.",
    [
      "responseStreamingMode",
      "enableProviderUpdateChecks",
      "autoUpdateProviders",
      "loadGuard",
      "continueThreadsAfterServerUpdate",
      "keepAwakeWhileAgentsWork",
      "sidebarAutoSettleAfterDays",
      "compactIdleThreads",
      "idleCompaction",
      "snoozeLimitedThreads",
      "autoResumeLimitedThreads",
      "snoozePresets",
      "hiddenThreadTags",
      "hideTaggedThreads",
      "sidebarAutoSettleKeepPullRequests",
      "sidebarAutoSettleOnMerge",
      "backgroundActivity",
      "automaticGitFetchInterval",
      "providerHealthRefreshInterval",
      "backgroundActivityProfile",
      "backgroundCompactionEnabled",
    ],
  ),
  ...serverLocal(
    "Hardware, biometric fallback, device hosts, network reachability, and agent device or browser access are bound to this machine.",
    [
      "enableAgentBrowserAccess",
      "identityFaceSimilarityThreshold",
      "identityTouchIdFallbackEnabled",
      "enablePreviewTunnel",
      "projectAgentBrowserAccessOverrides",
      "enableAgentDeviceAccess",
      "enableDeviceSupport",
      "deviceOnboardingCompleted",
      "deviceHosts",
      "easDeviceHosts",
      "simlockDeviceHosts",
      "simlockDeviceHostsEnabled",
    ],
  ),
  ...serverLocal(
    "Speech recognition models, personal speech models, speaker embeddings, hardware acceleration, local unload policy, project vocabulary, cleanup model, and speech cloud credentials run or are stored on this environment.",
    [
      "cloudSpeechCredentials",
      "speechModelId",
      "speechPersonalModel",
      "tessVoiceProfiles",
      "speechAcceleration",
      "speechModelUnloadTimeout",
      "speechProjectCustomWords",
      "speechPostProcessingModelSelection",
    ],
  ),
  ...serverLocal(
    "Machine-local replacements for Tess behavior belong to the machine they tune and stay behind when she moves.",
    ["tessEnvironmentOverrides"],
  ),
  ...serverLocal(
    "Heavy model placement already describes machine capacity, so it is per environment; old override-map entries are accepted only for compatibility.",
    ["tessModelPlacement"],
  ).map((entry) => ({ ...entry, machineOverride: "legacy" as const })),
  ...serverLocal(
    "Project scripts, model defaults, runtime permission defaults, pull and project overrides, and project-folded compatibility state belong to the environment that owns those projects.",
    [
      "defaultAutoPull",
      "defaultProjectScripts",
      "projectScriptOverrides",
      "projectAutoPullOverrides",
      "defaultModelSelection",
      "fallbackModelSelection",
      "defaultRuntimeMode",
      "projectSettingsOverrides",
      "projectSettingsFolded",
    ],
  ),
  ...serverLocal(
    "Local schema and provider migration markers belong to the settings file they migrated.",
    ["providerDisplayNamesMigrated", "providerUsageAccessMigrated"],
  ),
  ...serverLocal(
    "Shared preference history and its persisted model projection are managed by the host, not ordinary portable settings.",
    ["sharedSettingsRevisions", "sharedSettingsTextGenerationSelection"],
  ),
  ...serverLocal(
    "Product experiment gates, sharing access, linked machines, workflows, prompt suggestions, and MCP gateway access are host capabilities and access policy.",
    [
      "githubStarPromptDismissed",
      "guestSharingEnabled",
      "linkedEnvironmentsEnabled",
      "checkLinkedEnvironments",
      "autoLinkEnvironmentsEnabled",
      "homeEnvironmentIds",
      "providerSignInSource",
      "providerSignInsToWorkers",
      "providerSignInBackups",
      "threadGroupsEnabled",
      "dismissedMcpSignIns",
      "disabledAgentMcpServers",
      "workflowsEnabled",
      "workflowSkippedRunsKept",
      "promptSuggestionsEnabled",
      "mcpGatewayEnabled",
    ],
  ),
  ...serverLocal(
    "Server-provided theme and environment identity defaults belong to the environment that presents them.",
    [
      "defaultTheme",
      "defaultThemeSetAt",
      "defaultAppearance",
      "defaultAppearanceSetAt",
      "environmentIcon",
      "environmentName",
      "defaultThreadEnvMode",
    ],
  ),
  ...serverLocal(
    "Text generation, thread titles, source-control writing, review guides, merge behavior, and disabled agent tools are ordinary environment or project policy, not Tess's portable personality.",
    [
      "textGenerationModelSelection",
      "threadTitleInstructions",
      "sourceControlWritingStyle",
      "sourceControlWriterModelSelection",
      "reviewGuidesEnabled",
      "reviewGuideModelSelection",
      "reviewGuideInstructions",
      "pullRequestMergeMethod",
      "disabledSkills",
    ],
  ),
  ...serverLocal(
    "Provider instances, accounts, commands, secret providers, source-control accounts, MCP servers, and text generators are credentials or executable configuration bound to this environment.",
    [
      "providerInstances",
      "removedProviderInstanceIds",
      "sourceControlHosts",
      "offeredSourceControlProviders",
      "textGenerators",
      "secretProviders",
      "mcpServers",
    ],
  ),
  ...serverLocal(
    "Observability endpoints, usage accounting, usage prices, aliases, filters, and limit sources are local operational or account configuration.",
    [
      "observability",
      "usageLimitSources",
      "usageHistoryRetentionDays",
      "usagePriceOverrides",
      "usageModelAliases",
      "usageModelFilter",
    ],
  ),

  ...clientFollows(
    "Legacy browser copies of Tess owner preferences converge onto her active host once; their semantic owner is Tess.",
    [
      "tessVoiceHudEnabled",
      "tessWakeWordEnabled",
      "tessWakeWordSensitivity",
      "tessAutoSpeakResponses",
      "tessFastRuntimeEnabled",
      "tessVoiceProfile",
      "tessModelSelection",
      "ttsRate",
    ],
  ),
  ...clientLocal(
    "Notifications, confirmations, appearance, typography, language, time, and rendering preferences belong to this app or device.",
    [
      "notificationMode",
      "inAppNotificationsEnabled",
      "usageLimitsShowUsed",
      "diffColorScheme",
      "chatWidth",
      "htmlPreviewWidth",
      "effortDisplay",
      "appearanceContrast",
      "panelAnimationDurationMs",
      "confirmQuit",
      "confirmThreadArchive",
      "confirmTerminalClose",
      "confirmThreadDelete",
      "confirmThreadUnpin",
      "diffFilesCollapsed",
      "diffIgnoreWhitespace",
      "diffLayout",
      "environmentIdentificationMode",
      "glassOpacity",
      "fontSizeInterface",
      "fontSizePrompt",
      "fontSizeCode",
      "fontSizeTerminal",
      "fontFamilyCode",
      "fontFamilyComposer",
      "fontFamilySans",
      "fontFamilyTerminal",
      "fontSmoothing",
      "onboardingCompletedAt",
      "githubStarPromptDismissed",
      "language",
      "timestampFormat",
      "wordWrap",
      "mathRenderingEnabled",
    ],
  ),
  ...clientLocal(
    "Connection routing and load-balancing choices are made by this client installation, not by Tess.",
    ["loadBalancingEnabled", "loadBalancingWeights"],
  ),
  ...clientLocal(
    "Browser profiles, viewport, zoom, recording, link, search, and floating-preview preferences belong to this app or device.",
    [
      "browserDefaultViewport",
      "browserDefaultZoomFactor",
      "browserDefaultAppearance",
      "browserRecordingFrameRate",
      "browserRecordingShowKeyPresses",
      "browserRecordingShowMousePresses",
      "browserLinkTarget",
      "browserSearchEngine",
      "browserCustomSearchUrl",
      "browserAutoShowFloatingPreview",
      "browserProfiles",
      "browserDefaultProfileId",
    ],
  ),
  ...clientLocal(
    "Composer, diff, pull-request, sidebar, thread-details, keyboard-interaction, and accessibility presentation preferences belong to this app or device.",
    [
      "persistComposerContextStrip",
      "pullRequestMergeMethodOverrides",
      "pullRequestLinksOpenInApp",
      "composerRichTextEnabled",
      "sendShortcut",
      "followUpBehavior",
      "sideThreadOpenTarget",
      "proactivePanelsEnabled",
      "showSkillsInSlashMenu",
      "boringSidebarEnabled",
      "boringSidebarMultilineRows",
      "toolCallVisibility",
      "screenReaderAnnouncements",
      "screenReaderWindowTitle",
      "threadDetailsUsageEnabled",
      "threadDetailsItems",
      "threadDetailsOrder",
      "threadPopoutWindowsEnabled",
      "sidebarRowLayout",
      "sidebarWorkingShelfEnabled",
      "sidebarProjectGroupingMode",
      "sidebarProjectGroupingOverrides",
      "sidebarProjectSortOrder",
      "sidebarThreadSortOrder",
    ],
  ),
  ...clientLocal(
    "Model favorites in client storage are legacy local copies of ordinary T3 preferences, not Tess behavior.",
    ["favorites", "providerModelPreferences"],
  ),
  ...clientLocal(
    "Microphones, dictation shortcuts, transcription language, local dictionary, cleanup prompts, and correction cues belong to the device capturing the audio.",
    [
      "voiceMicrophone",
      "readAloud",
      "voiceMicrophones",
      "voiceShortcutMode",
      "speechLanguage",
      "speechTranslateToEnglish",
      "speechCustomWords",
      "speechSilenceFiltering",
      "speechStreaming",
      "speechRemoveFillerWords",
      "speechPostProcessingPrompt",
      "speechCorrectionWord",
    ],
  ),
  ...clientLocal(
    "Screenshot capture behavior is desktop hardware and OS integration local to this device.",
    [
      "snapShotEnabled",
      "snapShotIncludeAccessibility",
      "snapShotShortcut",
      "snapShotPlaySound",
      "snapShotSound",
      "snapShotFlash",
      "snapShotAnimations",
    ],
  ),
];

export const tessSettingScopeEntry = (
  surface: TessSettingSurface,
  key: string,
): TessSettingScopeEntry | undefined =>
  TESS_SETTING_SCOPE_ENTRIES.find((entry) => entry.surface === surface && entry.key === key);

const TESS_FOLLOWS_SERVER_SETTING_KEYS = TESS_SETTING_SCOPE_ENTRIES.filter(
  (entry) => entry.surface === "server" && entry.scope === "follows_tess",
).map((entry) => entry.key);

export const isTessFollowsServerSettingKey = (key: string): boolean =>
  TESS_FOLLOWS_SERVER_SETTING_KEYS.includes(key);

export const TESS_MACHINE_OVERRIDE_RESOLUTION_SERVER_SETTING_KEYS =
  TESS_SETTING_SCOPE_ENTRIES.filter(
    (entry) =>
      entry.surface === "server" &&
      (entry.machineOverride === "supported" || entry.machineOverride === "legacy"),
  ).map((entry) => entry.key);
