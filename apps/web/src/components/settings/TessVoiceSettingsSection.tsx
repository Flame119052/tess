import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cancelEnvironmentTtsModelDownload,
  downloadEnvironmentTtsModel,
  getEnvironmentTtsModels,
  getEnvironmentTtsStatus,
  removeEnvironmentTtsModel,
  selectEnvironmentTtsModel,
  unloadEnvironmentVoiceModels,
  updateEnvironmentTtsSettings,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { listTessEntityHosts } from "@t3tools/client-runtime/tess-runtime";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type EnvironmentTtsModel,
  type EnvironmentTtsStatus,
  type TessEntityHost,
  type TessEnvironmentOverrides,
  type WakeWordSensitivity,
} from "@t3tools/contracts";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  DownloadIcon,
  PlayIcon,
  RefreshCwIcon,
  Trash2Icon,
  Volume2Icon,
  XIcon,
} from "lucide-react";
import * as Option from "effect/Option";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useMergedSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { TtsPlaybackController } from "../../speech/ttsPlayback";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useEnvironment } from "../../state/environments";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { TessVoiceEngineSettings } from "./TessVoiceEngineSettings";
import { TessVoiceCalibrationRow } from "./TessVoiceCalibration";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";

const formatMb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

const RATE_OPTIONS = [0.85, 0.95, 1.0, 1.1, 1.25, 1.4] as const;

export function TessVoiceSettingsSection({
  prepared: activePrepared,
  enginePrepared,
}: {
  readonly prepared: PreparedConnection | null;
  readonly enginePrepared: PreparedConnection | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settingsScope = useOptionalSettingsScope();
  const overrideEnvironmentId = settingsScope?.search.machine
    ? EnvironmentId.make(settingsScope.search.machine)
    : null;
  const scopedPrepared = Option.getOrNull(usePreparedConnection(overrideEnvironmentId));
  const prepared = scopedPrepared ?? activePrepared;
  const tessEnvironment = useEnvironment(prepared?.environmentId ?? null);
  const serverSettings = tessEnvironment?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const settings = useMergedSettings(serverSettings);
  const updateServerSettings = useUpdateEnvironmentSettings(prepared?.environmentId ?? null);
  const canManage = useEnvironmentScope(prepared?.environmentId ?? null, AuthSettingsWriteScope);
  const machineOverrideActive =
    overrideEnvironmentId !== null && prepared?.environmentId === overrideEnvironmentId;
  const overrideKey = (key: keyof TessEnvironmentOverrides) =>
    Object.hasOwn(serverSettings.tessEnvironmentOverrides, key);
  const writeTessSettings = (patch: Partial<TessEnvironmentOverrides>) => {
    if (!machineOverrideActive) return updateServerSettings(patch);
    return updateServerSettings({
      tessEnvironmentOverrides: { ...serverSettings.tessEnvironmentOverrides, ...patch },
    });
  };
  const resetTessOverride = (key: keyof TessEnvironmentOverrides) => {
    const next = { ...serverSettings.tessEnvironmentOverrides };
    delete next[key];
    return updateServerSettings({ tessEnvironmentOverrides: next });
  };
  const withOverrideReset = (key: keyof TessEnvironmentOverrides, control: ReactNode) =>
    machineOverrideActive && overrideKey(key) ? (
      <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
        {control}
        <Button
          type="button"
          size="micro"
          variant="ghost-muted"
          onClick={() => void resetTessOverride(key)}
        >
          <T>Reset to Tess</T>
        </Button>
      </span>
    ) : (
      control
    );

  const [status, setStatus] = useState<EnvironmentTtsStatus | null>(null);
  const [entityHosts, setEntityHosts] = useState<readonly TessEntityHost[]>([]);
  const [models, setModels] = useState<readonly EnvironmentTtsModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [testingVoice, setTestingVoice] = useState(false);
  const [requestedDownload, setRequestedDownload] = useState<string | null>(null);

  const ttsPlayerRef = useRef<TtsPlaybackController | null>(null);

  const refresh = useStableCallback(async (connection: PreparedConnection) => {
    const [nextStatus, nextModels, nextHosts] = await Promise.all([
      runEnvironmentSpeech(getEnvironmentTtsStatus(connection)).catch(() => null),
      runEnvironmentSpeech(getEnvironmentTtsModels(connection)).catch(() => null),
      listTessEntityHosts(connection).catch(() => null),
    ]);
    if (nextStatus) setStatus(nextStatus);
    if (nextModels) setModels(nextModels.models);
    if (nextHosts) setEntityHosts(nextHosts.hosts);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches TTS catalog and live memory telemetry when environment connects
  useEffect(() => {
    if (!prepared) return;
    void refresh(prepared);
  }, [prepared, refresh]);

  const activeStatus = prepared ? status : null;
  const activeModels = prepared ? models : [];

  const downloading =
    requestedDownload !== null ||
    activeModels.some((model) => model.state === "downloading" || model.state === "verifying");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls download progress while a TTS model download is active
  useEffect(() => {
    if (!prepared || !downloading) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      await refresh(prepared);
      if (!cancelled) timer = window.setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [downloading, prepared, refresh]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes preview audio player on unmount
  useEffect(() => {
    return () => {
      ttsPlayerRef.current?.dispose();
      ttsPlayerRef.current = null;
    };
  }, []);

  const runAction = async (label: string, work: () => Promise<unknown>, downloadId?: string) => {
    if (!prepared || !canManage) return;
    if (downloadId) setRequestedDownload(downloadId);
    else setBusy(true);
    const failed = await work().then(
      () => null,
      (error: unknown) => error,
    );
    if (failed) {
      toastManager.add({
        type: "error",
        title: label,
        description:
          failed instanceof Error
            ? (thrownErrorMessage(failed, m) ?? failed.message)
            : String(failed),
      });
    }
    if (downloadId) setRequestedDownload(null);
    else setBusy(false);
    await refresh(prepared);
  };

  const testVoice = async () => {
    if (!ttsPlayerRef.current) ttsPlayerRef.current = new TtsPlaybackController();
    setTestingVoice(true);
    await ttsPlayerRef.current
      .speak("Hey, I'm Tess. Your local voice pipeline is ready.", {
        prepared,
        ...(activeStatus?.supported
          ? { voiceId: activeStatus.voiceId, rate: activeStatus.rate }
          : {}),
      })
      .catch(() => undefined);
    setTestingVoice(false);
    if (prepared) await refresh(prepared);
  };

  const supported = activeStatus?.supported ? activeStatus : null;
  const memory = supported?.memory ?? null;
  const memoryPercent = memory
    ? Math.min(100, Math.round((memory.totalRssBytes / Math.max(1, memory.budgetBytes)) * 100))
    : 0;
  const controlsDisabled = busy || downloading || !canManage;

  const writeModelPlacement = (role: "mind" | "tts", value: string | null) => {
    if (value === null) return;
    const current = settings.tessModelPlacement;
    const nextRule =
      value === "local" || value === "auto"
        ? { mode: value, hostId: null }
        : value.startsWith("host:")
          ? { mode: "host" as const, hostId: value.slice(5) }
          : null;
    if (nextRule === null) return;
    void writeTessSettings({
      tessModelPlacement: {
        ...current,
        [role]: nextRule,
      },
    });
  };
  const placementSelect = (role: "mind" | "tts", label: string) => {
    const rule = settings.tessModelPlacement[role];
    const value: string =
      rule.mode === "host"
        ? rule.hostId === null
          ? "local"
          : `host:${rule.hostId}`
        : rule.mode === "auto"
          ? "auto"
          : "local";
    const hostOptions = entityHosts.filter(
      (host) =>
        host.hostId !== prepared?.environmentId &&
        host.environmentId !== null &&
        host.machineSetup?.approved === true,
    );
    return withOverrideReset(
      "tessModelPlacement",
      <Select value={value} onValueChange={(next) => writeModelPlacement(role, next)}>
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue>
            {value === "local"
              ? gt("Run here")
              : value === "auto"
                ? gt("Automatic")
                : (hostOptions.find((host) => `host:${host.hostId}` === value)?.label ??
                  gt("Named machine"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          <SelectItem value="local">{gt("Run here")}</SelectItem>
          <SelectItem value="auto">{gt("Automatic")}</SelectItem>
          {hostOptions.map((host) => (
            <SelectItem key={host.hostId} value={`host:${host.hostId}`}>
              {host.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>,
    );
  };

  const sensitivityLabels: Record<WakeWordSensitivity, string> = {
    low: gt("Low (strict)"),
    balanced: gt("Balanced"),
    high: gt("High (tolerant)"),
  };

  return (
    <>
      <SettingsSection id="tess-voice-coordinator" title={gt("Tess Voice & Wake Word")}>
        <p className="mb-3 text-xs text-muted-foreground">
          <T>
            These choices follow Tess when she moves. When one machine is selected above, a change
            can stay on that machine and be reset to Tess’s value. Microphone hardware stays this
            computer only.
          </T>
        </p>
        <SettingsRow
          {...setting("tess-wake-word")}
          title={gt("Tess Voice HUD")}
          description={gt(
            "Show the floating Tess coordinator bar (toggle anytime with Mod+Shift+V).",
          )}
          control={withOverrideReset(
            "tessVoiceHudEnabled",
            <Switch
              aria-label={gt("Tess Voice HUD")}
              checked={settings.tessVoiceHudEnabled}
              onCheckedChange={(checked) =>
                void writeTessSettings({ tessVoiceHudEnabled: checked })
              }
            />,
          )}
        />
        <SettingsRow
          title={gt("Wake word (“Tess”)")}
          description={gt(
            "Opt-in hands-free listening gated by Silero VAD. Say “Tess” or “Hey Tess” to interrupt and give a command.",
          )}
          control={withOverrideReset(
            "tessWakeWordEnabled",
            <Switch
              aria-label={gt("Wake word “Tess”")}
              checked={settings.tessWakeWordEnabled}
              onCheckedChange={(checked) =>
                void writeTessSettings({
                  tessWakeWordEnabled: checked,
                  ...(checked ? { tessVoiceHudEnabled: true } : {}),
                })
              }
            />,
          )}
        />
        <SettingsRow
          title={gt("Wake word sensitivity")}
          description={gt("Higher sensitivity catches softer speech; lower reduces false wakes.")}
          control={withOverrideReset(
            "tessWakeWordSensitivity",
            <Select
              value={settings.tessWakeWordSensitivity}
              onValueChange={(value) => {
                if (value === "low" || value === "balanced" || value === "high") {
                  void writeTessSettings({ tessWakeWordSensitivity: value });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Wake word sensitivity")}>
                <SelectValue>{sensitivityLabels[settings.tessWakeWordSensitivity]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {(["low", "balanced", "high"] as const).map((tier) => (
                  <SelectItem key={tier} value={tier}>
                    {sensitivityLabels[tier]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>,
          )}
        />
        <TessVoiceCalibrationRow prepared={prepared} />
        <SettingsRow
          title={gt("Speak Tess replies aloud")}
          description={gt("Automatically read responses from your pinned Tess coordinator thread.")}
          control={withOverrideReset(
            "tessAutoSpeakResponses",
            <Switch
              aria-label={gt("Speak Tess replies aloud")}
              checked={settings.tessAutoSpeakResponses}
              onCheckedChange={(checked) =>
                void writeTessSettings({ tessAutoSpeakResponses: checked })
              }
            />,
          )}
        />
      </SettingsSection>

      <SettingsSection id="tess-model-execution" title={gt("Heavy Model Execution")}>
        <p className="mb-3 text-xs text-muted-foreground">
          <T>
            Only approved machines can run Tess’s heavy inference. The voice front end (echo
            cancellation, listening, name detection, and speech-to-text) always stays beside the
            microphone. If a chosen machine cannot answer, execution falls back here.
          </T>
        </p>
        <SettingsRow
          title={gt("Tess’s mind")}
          description={
            settings.tessRuntime.providerMode === "subscription-cli"
              ? gt(
                  "Subscription CLI chat runs on Tess’s active machine. To offload chat, configure an API model.",
                )
              : gt(
                  "Where chat inference runs while this machine is Tess’s active host: here, automatically on a less-loaded approved machine, or on one named machine.",
                )
          }
          control={
            settings.tessRuntime.providerMode === "subscription-cli"
              ? null
              : placementSelect("mind", gt("Tess mind execution"))
          }
        />
        <SettingsRow
          title={gt("Voice synthesis")}
          description={gt(
            "Where heavy speech-tier inference runs. Playback still comes back to the machine speaking to you.",
          )}
          control={placementSelect("tts", gt("Voice synthesis execution"))}
        />
      </SettingsSection>

      <SettingsSection id="tess-local-tts" title={gt("Local Voice Output (TTS)")}>
        <p className="mb-3 text-xs text-muted-foreground">
          <T>
            Her voice and speaking rate follow Tess. Downloaded model files stay on each computer.
          </T>
        </p>
        <SettingsRow
          {...setting("tess-tts")}
          title={gt("Voice & speaking rate")}
          description={
            supported
              ? gt("Active engine: {model}. Falls back to zero-RAM system voice when unloaded.", {
                  model: supported.model,
                })
              : gt("Connect an environment to configure local neural text-to-speech.")
          }
          control={
            <div className="flex flex-wrap items-center gap-1.5">
              {supported ? (
                <>
                  <Select
                    value={supported.voiceId}
                    disabled={controlsDisabled}
                    onValueChange={(value) => {
                      if (value && prepared) {
                        if (machineOverrideActive) {
                          void writeTessSettings({ ttsVoiceId: value });
                        } else {
                          void runAction(gt("Could not change TTS voice"), () =>
                            runEnvironmentSpeech(
                              updateEnvironmentTtsSettings(prepared, { voiceId: value }),
                            ),
                          );
                        }
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt("TTS voice preset")}>
                      <SelectValue>
                        {supported.voices.find((voice) => voice.id === supported.voiceId)?.name ??
                          supported.voiceId}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {supported.voices.map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {voice.name} ({voice.accent})
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={String(supported.rate)}
                    disabled={controlsDisabled}
                    onValueChange={(value) => {
                      const nextRate = Number(value);
                      if (Number.isFinite(nextRate) && prepared) {
                        if (machineOverrideActive) {
                          void writeTessSettings({ ttsRate: nextRate });
                        } else {
                          void runAction(gt("Could not change speaking rate"), () =>
                            runEnvironmentSpeech(
                              updateEnvironmentTtsSettings(prepared, { rate: nextRate }),
                            ),
                          );
                        }
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Speaking rate")}>
                      <SelectValue>{`${supported.rate.toFixed(2).replace(/\.00$/, "")}x`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {RATE_OPTIONS.map((rate) => (
                        <SelectItem key={rate} value={String(rate)}>
                          {`${rate}x`}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {machineOverrideActive && overrideKey("ttsVoiceId") ? (
                    <Button
                      type="button"
                      size="micro"
                      variant="ghost-muted"
                      onClick={() => void resetTessOverride("ttsVoiceId")}
                    >
                      <T>Reset voice</T>
                    </Button>
                  ) : null}
                  {machineOverrideActive && overrideKey("ttsRate") ? (
                    <Button
                      type="button"
                      size="micro"
                      variant="ghost-muted"
                      onClick={() => void resetTessOverride("ttsRate")}
                    >
                      <T>Reset rate</T>
                    </Button>
                  ) : null}
                </>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={testingVoice}
                onClick={() => void testVoice()}
              >
                {testingVoice ? <Volume2Icon /> : <PlayIcon />}
                <T>Test voice</T>
              </Button>
            </div>
          }
        >
          {activeModels.length > 0 && prepared ? (
            <div className="mt-3 divide-y divide-border/60 rounded-lg border border-border/60">
              {activeModels.map((model) => {
                const isDownloading =
                  model.state === "downloading" ||
                  model.state === "verifying" ||
                  requestedDownload === model.id;
                const percent =
                  model.size > 0
                    ? speechModelDownloadPercent(model.downloaded ?? 0, model.size)
                    : 100;
                return (
                  <div
                    key={model.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{model.name}</span>
                        {model.recommended ? (
                          <Badge variant="outline">
                            <T>Recommended</T>
                          </Badge>
                        ) : null}
                        <Badge variant="outline">
                          {model.size > 0 ? formatMb(model.size) : gt("0 MB")}
                        </Badge>
                        <Badge variant="outline">
                          <T>
                            ~<Var>{model.estimatedRssMb}</Var> MB RAM
                          </T>
                        </Badge>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">{model.description}</p>
                      {isDownloading ? (
                        <p className="mt-1 text-2xs text-muted-foreground">
                          {model.state === "verifying"
                            ? gt("Verifying SHA-256…")
                            : gt("{percent}% downloaded", { percent })}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {isDownloading ? (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="outline"
                          aria-label={gt("Cancel {name} download", { name: model.name })}
                          onClick={() =>
                            void runAction(gt("Could not cancel TTS download"), () =>
                              runEnvironmentSpeech(
                                cancelEnvironmentTtsModelDownload(prepared, model.id),
                              ),
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      ) : model.state === "downloadable" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={controlsDisabled}
                          onClick={() =>
                            void runAction(
                              gt("Could not download TTS model"),
                              () =>
                                runEnvironmentSpeech(
                                  downloadEnvironmentTtsModel(prepared, model.id),
                                ),
                              model.id,
                            )
                          }
                        >
                          <DownloadIcon />
                          <T>Download</T>
                        </Button>
                      ) : model.active ? (
                        <Button type="button" size="sm" variant="secondary" disabled>
                          <CheckIcon />
                          <T>Selected</T>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={controlsDisabled}
                          onClick={() =>
                            void runAction(gt("Could not select TTS model"), () =>
                              runEnvironmentSpeech(selectEnvironmentTtsModel(prepared, model.id)),
                            )
                          }
                        >
                          <T>Use model</T>
                        </Button>
                      )}
                      {model.state === "installed" && model.engine !== "system" ? (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="outline"
                          disabled={controlsDisabled}
                          aria-label={gt("Delete {name}", { name: model.name })}
                          onClick={() =>
                            void runAction(gt("Could not delete TTS model"), () =>
                              runEnvironmentSpeech(removeEnvironmentTtsModel(prepared, model.id)),
                            )
                          }
                        >
                          <Trash2Icon />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </SettingsRow>

        {enginePrepared ? (
          <TessVoiceEngineSettings key={enginePrepared.environmentId} prepared={enginePrepared} />
        ) : null}

        {memory && prepared ? (
          <SettingsRow
            {...setting("tess-voice-memory")}
            title={gt("Combined voice memory")}
            description={gt(
              "Live RSS across STT ({stt}), Silero VAD ({vad}), TTS ({tts}), and the voice sidecar ({sidecar}). The budget is {budget}.",
              {
                stt: formatMb(memory.sttRssBytes),
                vad: formatMb(memory.vadRssBytes),
                tts: formatMb(memory.ttsRssBytes),
                sidecar: formatMb(memory.sidecarRssBytes),
                budget: formatMb(memory.budgetBytes),
              },
            )}
            control={
              <div className="flex items-center gap-1.5">
                <Badge variant="outline">
                  {formatMb(memory.totalRssBytes)} / {formatMb(memory.budgetBytes)}
                </Badge>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt("Refresh voice memory")}
                  onClick={() => void refresh(prepared)}
                >
                  <RefreshCwIcon />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || memory.totalRssBytes === 0}
                  onClick={() =>
                    void runAction(gt("Could not unload voice models"), () =>
                      runEnvironmentSpeech(unloadEnvironmentVoiceModels(prepared)),
                    )
                  }
                >
                  <T>Unload all</T>
                </Button>
              </div>
            }
          >
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-primary transition-[width] duration-200"
                style={{ width: `${memoryPercent}%` }}
              />
            </div>
          </SettingsRow>
        ) : null}
      </SettingsSection>
    </>
  );
}
