import { useProjects, useThreadShells } from "../../state/entities";
import { useTessVoice } from "../tess/TessVoiceStrip";
import { TessModelPicker } from "../voice/TessModelPicker";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  actOnTessDream,
  getTessDreamSettings,
  getTessRsiApprovalPage,
  getTessRuntimeNotifications,
  setTessDreamSettings,
  setTessRsiKillSwitch,
  setTessRuntimeNotificationsMuted,
} from "@t3tools/client-runtime/tess-runtime";
import {
  AuthSettingsWriteScope,
  TESS_SETTING_SCOPE_ENTRIES,
  type ComputerUseMode,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomValue } from "@effect/atom-react";
import { TessMark } from "../TessMark";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { TessMindSettingsBody } from "./TessMindSettingsPanel";
import { friendlyModelName, plainErrorMessage } from "./tessFriendly";

/** Toast detail for a failed action; a bare code says nothing a person can use. */
function plainFailureDetail(error: unknown): { description?: string } {
  const message = plainErrorMessage(error instanceof Error ? error.message : String(error));
  return message === null ? {} : { description: message };
}

function scopeTag(key: string): "machine" | "tess" {
  const entry = TESS_SETTING_SCOPE_ENTRIES.find(
    (candidate) => candidate.surface === "server" && candidate.key === key,
  );
  return entry?.scope === "per_environment" ? "machine" : "tess";
}

function ScopeBadge({ scope }: { readonly scope: "machine" | "tess" | "device" }) {
  const gt = useGT();
  const interfaceMode = useClientSettings((settings) => settings.interfaceMode);
  if (interfaceMode === "simple") return null;
  return (
    <Badge variant="outline" size="sm">
      {scope === "machine"
        ? gt`This machine`
        : scope === "tess"
          ? gt`Follows Tess`
          : gt`This device`}
    </Badge>
  );
}

function SubLabel({ children }: { readonly children: ReactNode }) {
  return (
    <div className="px-3 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:px-4">
      {children}
    </div>
  );
}

export function TessSettingsPage() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  return (
    <SettingsPageContainer>
      <div className="flex items-center gap-3 px-3 sm:px-4">
        <TessMark size={28} />
        <div>
          <h1 className="font-tess-display text-2xl text-foreground">{gt`Tess`}</h1>
          <p className="text-sm text-muted-foreground">
            {gt`Make Tess feel at home: her voice, personality, and models.`}{" "}
            <Link to="/intro" className="text-primary underline-offset-4 hover:underline">
              {gt`Replay the intro`}
            </Link>
          </p>
        </div>
      </div>
      <SettingsSection
        title={gt`Voice & behavior`}
        description={gt`Choose how Tess listens, replies, and improves.`}
      >
        <OwnerNameRow />
        <VoiceSwitches />
        <MindSwitches prepared={prepared} />
        <DreamingSwitches prepared={prepared} />
      </SettingsSection>
      <SettingsSection
        id="tess-mind"
        title={gt`Personality & models`}
        description={gt`How Tess talks to you and which models she uses.`}
      >
        <div className="px-3 py-2 sm:px-4">
          <TessBrainSettings />
          <TessMindSettingsBody area="tess" />
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SwitchRow(props: {
  readonly title: string;
  readonly description: string;
  readonly scope?: "machine" | "tess" | "device";
  readonly settingKey: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (on: boolean) => void;
}) {
  const scope = props.scope ?? scopeTag(props.settingKey);
  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      control={
        <span className="flex items-center gap-2">
          <ScopeBadge scope={scope} />
          <Switch
            aria-label={props.title}
            checked={props.checked}
            disabled={props.disabled ?? false}
            onCheckedChange={props.onChange}
          />
        </span>
      }
    />
  );
}

export function ComputerUseSwitches({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const disabled = usePrimarySettings((settings) => settings.tessComputerUseDisabledModes);
  const update = useUpdatePrimarySettings();
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);

  const setMode = (mode: ComputerUseMode, on: boolean) =>
    void update({
      tessComputerUseDisabledModes: on
        ? disabled.filter((value) => value !== mode)
        : [...disabled.filter((value) => value !== mode), mode],
    });

  const modes: ReadonlyArray<{ mode: ComputerUseMode; title: string; detail: string }> = [
    {
      mode: "privateBrowser",
      title: gt`Private browser`,
      detail: gt`Her own browser. She can't see your tabs or accounts.`,
    },
    {
      mode: "pairedBrowser",
      title: gt`Your browser`,
      detail: gt`Only sites you allow, in your signed-in browser. You can take over any time.`,
    },
    {
      mode: "backgroundWorkspace",
      title: gt`Hidden workspace`,
      detail: gt`Works in a hidden workspace without touching your screen.`,
    },
    {
      mode: "delegatedAgent",
      title: gt`Hand off to agents`,
      detail: gt`Real work runs as a coding agent with its own thread.`,
    },
    {
      mode: "realScreen",
      title: gt`Your screen`,
      detail: gt`Mouse and keyboard on your real screen. She asks first, every time.`,
    },
  ];

  return (
    <>
      <SubLabel>{gt`Computer use`}</SubLabel>
      {modes.map((item) => (
        <SwitchRow
          key={item.mode}
          title={item.title}
          description={item.detail}
          scope="machine"
          settingKey="tessComputerUseDisabledModes"
          checked={!disabled.includes(item.mode)}
          disabled={!canManage}
          onChange={(on) => setMode(item.mode, on)}
        />
      ))}
    </>
  );
}

function OwnerNameRow() {
  const gt = useGT();
  const userName = usePrimarySettings((settings) => settings.tessUserName);
  const update = useUpdatePrimarySettings();
  const save = (value: string) => {
    const trimmed = value.trim().slice(0, 120);
    if (trimmed !== userName) update({ tessUserName: trimmed });
  };
  return (
    <>
      <SubLabel>{gt`You`}</SubLabel>
      <SettingsRow
        serverScoped
        settingKeys={["tessUserName"]}
        title={gt`What Tess calls you`}
        description={gt`She uses it when she speaks to you. Leave it empty if you prefer no name.`}
        control={
          <span className="flex w-full items-center gap-2">
            <ScopeBadge scope="tess" />
            <span className="min-w-0 flex-1 @min-[32rem]/settings-row:w-48 @min-[32rem]/settings-row:flex-none">
              <Input
                key={userName}
                aria-label={gt`What Tess calls you`}
                autoComplete="given-name"
                defaultValue={userName}
                maxLength={120}
                placeholder={gt`Your name`}
                onBlur={(event) => save(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            </span>
          </span>
        }
      />
    </>
  );
}

function VoiceSwitches() {
  const gt = useGT();
  const wake = usePrimarySettings((settings) => settings.tessWakeWordEnabled);
  const speak = usePrimarySettings((settings) => settings.tessAutoSpeakResponses);
  const fast = usePrimarySettings((settings) => settings.tessFastRuntimeEnabled);
  const update = useUpdatePrimarySettings();
  return (
    <>
      <SubLabel>{gt`Voice`}</SubLabel>
      <SwitchRow
        title={gt`"Hey Tess"`}
        description={gt`Listens for her name, so you can talk hands-free.`}
        scope="tess"
        settingKey="tessWakeWordEnabled"
        checked={wake}
        onChange={(on) => void update({ tessWakeWordEnabled: on })}
      />
      <SwitchRow
        title={gt`Speak replies`}
        description={gt`Reads her answers out loud.`}
        scope="tess"
        settingKey="tessAutoSpeakResponses"
        checked={speak}
        onChange={(on) => void update({ tessAutoSpeakResponses: on })}
      />
      <SwitchRow
        title={gt`Fast replies`}
        description={gt`Tess answers you directly, speaking each sentence as it arrives. Needs "Speak replies" on; bigger jobs still go to a coding agent.`}
        scope="tess"
        settingKey="tessFastRuntimeEnabled"
        checked={fast}
        onChange={(on) => void update({ tessFastRuntimeEnabled: on })}
      />
    </>
  );
}

function MindSwitches({ prepared }: { readonly prepared: PreparedConnection | null }) {
  const gt = useGT();
  const [fetchedPaused, setPaused] = useState<boolean | null>(null);
  const paused = prepared ? fetchedPaused : null;
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the improvement kill switch from Tess's server when the connection changes
  useEffect(() => {
    if (!prepared) return;
    let cancelled = false;
    void getTessRsiApprovalPage(prepared)
      .then((page) => {
        if (!cancelled) setPaused(page.killSwitchEngaged);
      })
      .catch(() => {
        if (!cancelled) setPaused(null);
      });
    return () => {
      cancelled = true;
    };
  }, [prepared]);

  const toggle = (selfImprovementOn: boolean) => {
    if (!prepared) return;
    setBusy(true);
    void setTessRsiKillSwitch(prepared, { engaged: !selfImprovementOn })
      .then(() => setPaused(!selfImprovementOn))
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Tess could not do that.`,
          ...plainFailureDetail(error),
        });
      })
      .finally(() => setBusy(false));
  };

  return (
    <>
      <SubLabel>{gt`Mind`}</SubLabel>
      <SwitchRow
        title={gt`Self-improvement`}
        description={gt`Tess tries small changes so she gets better for you. Nothing changes without your approval.`}
        scope="tess"
        settingKey="tessRuntime"
        checked={paused === false}
        disabled={paused === null || busy}
        onChange={toggle}
      />
    </>
  );
}

export function DreamingSwitches({ prepared }: { readonly prepared: PreparedConnection | null }) {
  const gt = useGT();
  const [state, setState] = useState<{
    settings: import("@t3tools/contracts").TessDreamSettings;
    status: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the dream control state from Tess's server when the connection changes
  useEffect(() => {
    if (!prepared) return;
    let cancelled = false;
    void getTessDreamSettings(prepared)
      .then((control) => {
        if (cancelled) return;
        setState({ settings: control.settings, status: control.status });
      })
      .catch(() => {
        if (!cancelled) setState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [prepared]);

  const toggle = (dreamingOn: boolean) => {
    if (!prepared) return;
    setBusy(true);
    if (!state) return;
    void setTessDreamSettings(prepared, { ...state.settings, enabled: dreamingOn })
      .then(() =>
        setState((current) =>
          current
            ? { ...current, settings: { ...current.settings, enabled: dreamingOn } }
            : current,
        ),
      )
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Tess could not do that.`,
          ...plainFailureDetail(error),
        });
      })
      .finally(() => setBusy(false));
  };

  const runNow = () => {
    if (!prepared) return;
    setBusy(true);
    void actOnTessDream(prepared, { type: "run", force: false })
      .then((result) => {
        const status = "status" in result ? result.status : null;
        toastManager.add({
          type: "success",
          title:
            status === "completed"
              ? gt`Tess finished dreaming.`
              : status === "skipped"
                ? gt`Tess is not ready to dream yet.`
                : gt`Tess could not dream just now.`,
        });
      })
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Tess could not do that.`,
          ...plainFailureDetail(error),
        });
      })
      .finally(() => setBusy(false));
  };

  if (state === null) return null;
  const hours = Math.round(state.settings.intervalMs / 3_600_000);
  return (
    <>
      <SubLabel>{gt`Dreaming`}</SubLabel>
      <SwitchRow
        title={gt`Dream between sessions`}
        description={
          state.settings.enabled
            ? gt`While you are away, Tess tidies what she learned — about every ${{ count: hours }} hours, only when the machine is idle.`
            : gt`While you are away, Tess can tidy what she learned. Off right now.`
        }
        scope="tess"
        settingKey="tessRuntime"
        checked={state.settings.enabled}
        disabled={busy}
        onChange={toggle}
      />
      {state.settings.enabled ? (
        <div className="px-3 pb-2 sm:px-4">
          <button
            type="button"
            disabled={busy}
            onClick={runNow}
            className="text-xs text-primary underline-offset-4 hover:underline disabled:opacity-50"
          >
            {gt`Dream now`}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function PrivacySwitches({ prepared }: { readonly prepared: PreparedConnection | null }) {
  const gt = useGT();
  const [fetchedMuted, setMuted] = useState<boolean | null>(null);
  const muted = prepared ? fetchedMuted : null;
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the notification mute from Tess's server when the connection changes
  useEffect(() => {
    if (!prepared) return;
    let cancelled = false;
    void getTessRuntimeNotifications(prepared)
      .then((result) => {
        if (!cancelled) setMuted(result?.state.muted ?? null);
      })
      .catch(() => {
        if (!cancelled) setMuted(null);
      });
    return () => {
      cancelled = true;
    };
  }, [prepared]);

  const toggle = (notificationsOn: boolean) => {
    if (!prepared) return;
    setBusy(true);
    void setTessRuntimeNotificationsMuted(prepared, !notificationsOn)
      .then(() => setMuted(!notificationsOn))
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Tess could not do that.`,
          ...plainFailureDetail(error),
        });
      })
      .finally(() => setBusy(false));
  };

  if (muted === null) return null;
  return (
    <>
      <SubLabel>{gt`Privacy`}</SubLabel>
      <SwitchRow
        title={gt`Updates about background work`}
        description={gt`Tess tells you when background work finishes, fails, or gets blocked.`}
        scope="tess"
        settingKey="tessRuntime"
        checked={!muted}
        disabled={busy}
        onChange={toggle}
      />
    </>
  );
}

export function ViewSwitches() {
  const gt = useGT();
  const interfaceMode = useClientSettings((settings) => settings.interfaceMode);
  return (
    <>
      <SubLabel>{gt`View`}</SubLabel>
      <SwitchRow
        title={gt`Simple view`}
        description={gt`Shows tasks and answers instead of every tool and detail.`}
        scope="device"
        settingKey="interfaceMode"
        checked={interfaceMode === "simple"}
        onChange={(on) => void updateClientSettings({ interfaceMode: on ? "simple" : "dev" })}
      />
    </>
  );
}

function TessBrainSettings() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const tess = useTessVoice();
  const threads = useThreadShells();
  const projects = useProjects();
  const ref = tess?.coordinatorThreadRef;
  const shell = ref
    ? threads.find(
        (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
      )
    : null;
  const project = projects.find((candidate) => candidate.environmentId === environmentId);
  const target = shell
    ? { kind: "thread" as const, shell }
    : project && environmentId
      ? {
          kind: "new" as const,
          environmentId,
          projectId: project.id,
          projectDefault: project.defaultModelSelection,
        }
      : null;
  return (
    <SettingsRow
      title={gt`Tess's main model`}
      description={
        target
          ? gt`Choose the model Tess uses when she talks with you.`
          : gt`Connect an account and add a project to choose Tess's model.`
      }
      control={target ? <TessModelPicker target={target} /> : null}
    />
  );
}
