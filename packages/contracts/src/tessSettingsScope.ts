import * as Schema from "effect/Schema";

export const TessSettingScope = Schema.Literals(["follows_tess", "per_environment"]);
export type TessSettingScope = typeof TessSettingScope.Type;

export const TessSettingSurface = Schema.Literals(["server", "client"]);
export type TessSettingSurface = typeof TessSettingSurface.Type;

export interface TessSettingScopeEntry {
  readonly surface: TessSettingSurface;
  readonly key: string;
  readonly scope: TessSettingScope;
  readonly reason: string;
}

/**
 * The ownership boundary for Tess-shaped settings. `follows_tess` means the value is part of her
 * portable personality or behavior; `per_environment` means the value describes the machine,
 * account, hardware, or local connection she happens to be using.
 */
export const TESS_SETTING_SCOPE_ENTRIES = [
  {
    surface: "server",
    key: "tessRuntime",
    scope: "follows_tess",
    reason:
      "Her brain, provider choice, behavior limits, and proactive privacy policy belong to Tess.",
  },
  {
    surface: "server",
    key: "tessConnectors",
    scope: "follows_tess",
    reason:
      "The configured connector set moves with Tess; its credentials move separately through encrypted handoff.",
  },
  {
    surface: "server",
    key: "tessVoiceProfiles",
    scope: "per_environment",
    reason: "Speaker verification depends on the local embedding model and recordings.",
  },
  {
    surface: "server",
    key: "tessEnvironmentOverrides",
    scope: "per_environment",
    reason:
      "Machine-specific replacements for Tess behavior belong to the machine they tune and stay behind when she moves.",
  },
  {
    surface: "server",
    key: "tessOwnerSettingsMigrationRevision",
    scope: "follows_tess",
    reason:
      "The marker that legacy browser-stored Tess preferences have converged must move with the settings it protects.",
  },
  {
    surface: "server",
    key: "tessUserName",
    scope: "follows_tess",
    reason: "How she addresses her owner is part of Tess, not of one machine.",
  },
  {
    surface: "server",
    key: "tessSettingsReplayReceipts",
    scope: "follows_tess",
    reason:
      "The highest settings write applied per origin is part of her portable settings and must survive a machine move.",
  },
  {
    surface: "server",
    key: "tessVoiceHudEnabled",
    scope: "follows_tess",
    reason:
      "Whether her coordinator is visible is an owner preference for Tess, not a machine capability.",
  },
  {
    surface: "server",
    key: "tessWakeWordEnabled",
    scope: "follows_tess",
    reason: "Whether she listens for her wake word is an owner preference for Tess.",
  },
  {
    surface: "server",
    key: "tessWakeWordSensitivity",
    scope: "follows_tess",
    reason: "Wake sensitivity tunes how Tess listens for her name.",
  },
  {
    surface: "server",
    key: "tessAutoSpeakResponses",
    scope: "follows_tess",
    reason: "Whether she speaks replies is an owner preference for Tess.",
  },
  {
    surface: "server",
    key: "tessFastRuntimeEnabled",
    scope: "follows_tess",
    reason: "Whether she uses her own fast runtime is part of Tess.",
  },
  {
    surface: "server",
    key: "tessVoiceProfile",
    scope: "follows_tess",
    reason: "Her calibrated voice profile belongs to Tess.",
  },
  {
    surface: "server",
    key: "tessModelSelection",
    scope: "follows_tess",
    reason: "Her default mind belongs to Tess.",
  },
  {
    surface: "server",
    key: "tessModelPlacement",
    scope: "per_environment",
    reason:
      "Where heavy model roles execute describes machine capacity and owner-approved placement, so it stays with the machine.",
  },
  {
    surface: "server",
    key: "tessComputerUseDisabledModes",
    scope: "per_environment",
    reason:
      "Which screens and browsers Tess may drive depends on the machine they belong to, so it stays with that machine.",
  },
  {
    surface: "server",
    key: "tessComputerUseBlockedApps",
    scope: "per_environment",
    reason:
      "Which local apps Tess may never drive depends on the machine those apps run on, so it stays with that machine.",
  },
  {
    surface: "server",
    key: "tessWakeModel",
    scope: "follows_tess",
    reason:
      "Wake-model behavior is part of how Tess listens, while the installed model files stay local.",
  },
  {
    surface: "server",
    key: "ttsModelId",
    scope: "follows_tess",
    reason: "Her chosen voice engine is part of Tess; the downloaded engine bytes stay local.",
  },
  {
    surface: "server",
    key: "ttsOutputTier",
    scope: "follows_tess",
    reason:
      "Her chosen speech quality lane is part of Tess; each machine only reports which lanes it can run.",
  },
  {
    surface: "server",
    key: "ttsVoiceId",
    scope: "follows_tess",
    reason: "Her voice is part of Tess.",
  },
  {
    surface: "server",
    key: "ttsRate",
    scope: "follows_tess",
    reason: "Her speaking rate is part of Tess and has one server-side source.",
  },
  {
    surface: "server",
    key: "ttsDirectionEnabled",
    scope: "follows_tess",
    reason: "Whether Tess applies speaking directions is part of her voice behavior.",
  },
  {
    surface: "server",
    key: "ttsModelUnloadTimeout",
    scope: "follows_tess",
    reason:
      "Her voice-memory policy moves with her; host capacity only decides whether the model is present.",
  },
  {
    surface: "client",
    key: "tessUserName",
    scope: "follows_tess",
    reason:
      "Legacy device copies of her owner's preferred name must converge on the server-side Tess value.",
  },
  {
    surface: "client",
    key: "tessVoiceHudEnabled",
    scope: "follows_tess",
    reason:
      "Whether her coordinator is visible is an owner preference for Tess, not a machine capability.",
  },
  {
    surface: "client",
    key: "tessWakeWordEnabled",
    scope: "follows_tess",
    reason: "Whether she listens for her wake word is an owner preference for Tess.",
  },
  {
    surface: "client",
    key: "tessWakeWordSensitivity",
    scope: "follows_tess",
    reason: "Wake sensitivity tunes how Tess listens for her name.",
  },
  {
    surface: "client",
    key: "tessAutoSpeakResponses",
    scope: "follows_tess",
    reason: "Whether she speaks replies is an owner preference for Tess.",
  },
  {
    surface: "client",
    key: "tessFastRuntimeEnabled",
    scope: "follows_tess",
    reason: "Whether she uses her own fast runtime is part of Tess.",
  },
  {
    surface: "client",
    key: "tessVoiceProfile",
    scope: "follows_tess",
    reason: "Her calibrated voice profile belongs to Tess.",
  },
  {
    surface: "client",
    key: "tessModelSelection",
    scope: "follows_tess",
    reason: "Her default mind belongs to Tess.",
  },
  {
    surface: "client",
    key: "ttsRate",
    scope: "follows_tess",
    reason:
      "Legacy client copies of her speaking rate must converge on the server-side Tess value.",
  },
  {
    surface: "client",
    key: "tessScreenControlGlowEnabled",
    scope: "per_environment",
    reason: "The screen edge light is a visual preference for the device Tess is controlling.",
  },
  {
    surface: "client",
    key: "tessBackgroundOrbEnabled",
    scope: "per_environment",
    reason: "The floating orb is a desktop presence preference for the device showing it.",
  },
  {
    surface: "client",
    key: "tessBackgroundOrbSize",
    scope: "per_environment",
    reason: "Orb size depends on the display and visibility needs of the device showing it.",
  },
  {
    surface: "client",
    key: "voiceMicrophone",
    scope: "per_environment",
    reason: "A microphone is a physical device attached to one client machine.",
  },
  {
    surface: "client",
    key: "voiceMicrophones",
    scope: "per_environment",
    reason: "Microphone ordering is hardware attached to one client machine.",
  },
] as const satisfies ReadonlyArray<TessSettingScopeEntry>;

/** Server settings whose live owner is Tess's active host. */
const TESS_FOLLOWS_SERVER_SETTING_KEYS = [
  "tessRuntime",
  "tessConnectors",
  "tessOwnerSettingsMigrationRevision",
  "tessUserName",
  "tessVoiceHudEnabled",
  "tessWakeWordEnabled",
  "tessWakeWordSensitivity",
  "tessAutoSpeakResponses",
  "tessFastRuntimeEnabled",
  "tessVoiceProfile",
  "tessModelSelection",
  "tessWakeModel",
  "ttsModelId",
  "ttsOutputTier",
  "ttsVoiceId",
  "ttsRate",
  "ttsModelUnloadTimeout",
  "ttsDirectionEnabled",
] as const;

export const isTessFollowsServerSettingKey = (key: string): boolean =>
  (TESS_FOLLOWS_SERVER_SETTING_KEYS as readonly string[]).includes(key);
