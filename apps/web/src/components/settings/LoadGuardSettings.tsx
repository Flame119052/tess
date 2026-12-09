import { useState } from "react";
import type { LoadGuardSettings } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { msg, useGT, useMessages } from "gt-react";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type LoadGuardChoice = "off" | "severe" | "elevated";

const LOAD_GUARD_CHOICE_LABELS: Record<LoadGuardChoice, string> = {
  off: msg("Off"),
  severe: msg("When it is struggling"),
  elevated: msg("As soon as it is busy"),
};

const choiceOf = (settings: LoadGuardSettings): LoadGuardChoice =>
  settings.enabled ? settings.pauseAt : "off";

function ThresholdInput(props: {
  readonly ariaLabel: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly disabled: boolean;
  readonly onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(props.value));
  const commit = () => {
    const parsed = Number(draft);
    if (Number.isFinite(parsed) && parsed >= props.min && parsed <= props.max) {
      props.onCommit(parsed);
    } else {
      setDraft(String(props.value));
    }
  };
  return (
    <Input
      aria-label={props.ariaLabel}
      className="w-20"
      type="number"
      inputMode="decimal"
      min={props.min}
      max={props.max}
      step={props.step}
      value={draft}
      disabled={props.disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

export function LoadGuardSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["loadGuard"]);
  const choice = choiceOf(settings.loadGuard);
  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard").id}
        title={searchableSetting("load-guard").title}
        description={gt`When this machine runs short of memory or slows down, new turns and delegated tasks wait in a queue instead of making it unresponsive. Running turns keep going, and queued work starts by itself, oldest first, once the load drops. Each queued item has a Start now anyway button.`}
        resetAction={
          Equal.equals(settings.loadGuard, DEFAULT_UNIFIED_SETTINGS.loadGuard) ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset queueing when busy to default`}
              onClick={() => updateSettings({ loadGuard: DEFAULT_UNIFIED_SETTINGS.loadGuard })}
            />
          )
        }
        control={
          <Select
            value={mixed ? null : choice}
            onValueChange={(value) => {
              if (value === "off") {
                updateSettings({ loadGuard: { enabled: false } });
              } else if (value === "severe" || value === "elevated") {
                updateSettings({ loadGuard: { enabled: true, pauseAt: value } });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-52" aria-label={gt`Queue when busy`}>
              <SelectValue>
                {(value: LoadGuardChoice | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(LOAD_GUARD_CHOICE_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="severe">
                {m(LOAD_GUARD_CHOICE_LABELS.severe)}
              </SelectItem>
              <SelectItem hideIndicator value="elevated">
                {m(LOAD_GUARD_CHOICE_LABELS.elevated)}
              </SelectItem>
              <SelectItem hideIndicator value="off">
                {m(LOAD_GUARD_CHOICE_LABELS.off)}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-cpu").id}
        title={searchableSetting("load-guard-cpu").title}
        description={gt`Sustained processor load per core at which new work waits. Two numbers: busy, then struggling.`}
        control={
          <div className="flex items-center gap-2">
            <ThresholdInput
              key={String(settings.loadGuard.cpuLoadElevatedRatio)}
              ariaLabel={gt`Processor load busy threshold`}
              value={settings.loadGuard.cpuLoadElevatedRatio}
              min={0.25}
              max={64}
              step={0.5}
              disabled={mixed || !settings.loadGuard.enabled}
              onCommit={(value) => updateSettings({ loadGuard: { cpuLoadElevatedRatio: value } })}
            />
            <ThresholdInput
              key={String(settings.loadGuard.cpuLoadSevereRatio)}
              ariaLabel={gt`Processor load struggling threshold`}
              value={settings.loadGuard.cpuLoadSevereRatio}
              min={0.25}
              max={64}
              step={0.5}
              disabled={mixed || !settings.loadGuard.enabled}
              onCommit={(value) => updateSettings({ loadGuard: { cpuLoadSevereRatio: value } })}
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-disk").id}
        title={searchableSetting("load-guard-disk").title}
        description={gt`Free disk space on this machine's data volume below which new work waits, in GiB. Two numbers: busy, then struggling.`}
        control={
          <div className="flex items-center gap-2">
            <ThresholdInput
              key={String(settings.loadGuard.diskFreeElevatedGiB)}
              ariaLabel={gt`Disk free busy threshold in GiB`}
              value={settings.loadGuard.diskFreeElevatedGiB}
              min={0}
              max={4096}
              step={1}
              disabled={mixed || !settings.loadGuard.enabled}
              onCommit={(value) =>
                updateSettings({ loadGuard: { diskFreeElevatedGiB: Math.round(value) } })
              }
            />
            <ThresholdInput
              key={String(settings.loadGuard.diskFreeSevereGiB)}
              ariaLabel={gt`Disk free struggling threshold in GiB`}
              value={settings.loadGuard.diskFreeSevereGiB}
              min={0}
              max={4096}
              step={1}
              disabled={mixed || !settings.loadGuard.enabled}
              onCommit={(value) =>
                updateSettings({ loadGuard: { diskFreeSevereGiB: Math.round(value) } })
              }
            />
          </div>
        }
      />
    </>
  );
}
