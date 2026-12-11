import { useState } from "react";
import type { LoadGuardHelpersHere, LoadGuardPauseAt, LoadGuardScope } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, MAX_LOAD_GUARD_HELPERS } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { msg, useGT, useMessages } from "gt-react";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const LOAD_GUARD_SCOPE_LABELS: Record<LoadGuardScope, string> = {
  all: msg("All threads"),
  agentStarted: msg("Only work an agent started"),
};

const LOAD_GUARD_HELPERS_HERE_LABELS: Record<LoadGuardHelpersHere, string> = {
  always: msg("Whenever it has room"),
  whenAsked: msg("Only when a task names it"),
};

const LOAD_GUARD_PAUSE_LABELS: Record<LoadGuardPauseAt, string> = {
  severe: msg("When it is struggling"),
  elevated: msg("As soon as it is busy"),
};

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
  const loadGuard = settings.loadGuard;
  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard").id}
        title={searchableSetting("load-guard").title}
        description={gt`When this machine runs short of memory, disk space, or processing power, new work waits in a queue instead of making it unresponsive. Running turns keep going, and queued work starts by itself, oldest first, once the load drops. Each queued item has a Start now anyway button. Swap, event-loop stalls and disk I/O always count unless this is off.`}
        resetAction={
          Equal.equals(loadGuard, DEFAULT_UNIFIED_SETTINGS.loadGuard) ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset queueing when busy to default`}
              onClick={() => updateSettings({ loadGuard: DEFAULT_UNIFIED_SETTINGS.loadGuard })}
            />
          )
        }
        control={
          <Switch
            checked={loadGuard.enabled}
            disabled={mixed}
            onCheckedChange={(checked) =>
              updateSettings({ loadGuard: { enabled: Boolean(checked) } })
            }
            aria-label={gt`Queue while this machine is busy`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-scope").id}
        title={searchableSetting("load-guard-scope").title}
        description={
          mixed || loadGuard.scope === "all"
            ? gt`Every thread waits, including a turn you start yourself.`
            : gt`Turns you start yourself always start. Only work another thread started, such as a subagent or a delegated task, waits.`
        }
        control={
          <Select
            value={mixed ? null : loadGuard.scope}
            onValueChange={(value) =>
              updateSettings({ loadGuard: { scope: value as LoadGuardScope } })
            }
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`What waits`}>
              <SelectValue>
                {(value: LoadGuardScope | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(LOAD_GUARD_SCOPE_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="all">
                {m(LOAD_GUARD_SCOPE_LABELS.all)}
              </SelectItem>
              <SelectItem hideIndicator value="agentStarted">
                {m(LOAD_GUARD_SCOPE_LABELS.agentStarted)}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-pause-at").id}
        title={searchableSetting("load-guard-pause-at").title}
        description={gt`Struggling: only severe pressure holds work, while a machine that is merely busy lets it start one item at a time. Busy: a busy machine holds work too.`}
        control={
          <Select
            value={mixed ? null : loadGuard.pauseAt}
            onValueChange={(value) => {
              if (value === "severe" || value === "elevated") {
                updateSettings({ loadGuard: { pauseAt: value } });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`When to wait`}>
              <SelectValue>
                {(value: LoadGuardPauseAt | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(LOAD_GUARD_PAUSE_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="severe">
                {m(LOAD_GUARD_PAUSE_LABELS.severe)}
              </SelectItem>
              <SelectItem hideIndicator value="elevated">
                {m(LOAD_GUARD_PAUSE_LABELS.elevated)}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-memory").id}
        title={searchableSetting("load-guard-memory").title}
        description={gt`Free memory below this share of the machine's memory, and when macOS reports memory pressure.`}
        control={
          <div className="flex items-center gap-2">
            <ThresholdInput
              key={String(loadGuard.memoryFreePercent)}
              ariaLabel={gt`Memory free threshold in percent`}
              value={loadGuard.memoryFreePercent}
              min={0}
              max={100}
              step={1}
              disabled={mixed || !loadGuard.enabled}
              onCommit={(value) =>
                updateSettings({ loadGuard: { memoryFreePercent: Math.round(value) } })
              }
            />
            <span className="text-muted-foreground text-xs">%</span>
            <Switch
              checked={loadGuard.memoryEnabled}
              disabled={mixed || !loadGuard.enabled}
              onCheckedChange={(checked) =>
                updateSettings({ loadGuard: { memoryEnabled: Boolean(checked) } })
              }
              aria-label={gt`Wait when memory is low`}
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-cpu").id}
        title={searchableSetting("load-guard-cpu").title}
        description={gt`Sustained processor load per core at which new work waits. Load counts disk waits too, so it is counted only while the CPUs are nearly all busy.`}
        control={
          <div className="flex items-center gap-2">
            <ThresholdInput
              key={String(loadGuard.cpuLoadPerCore)}
              ariaLabel={gt`Processor load per core threshold`}
              value={loadGuard.cpuLoadPerCore}
              min={0.25}
              max={64}
              step={0.5}
              disabled={mixed || !loadGuard.enabled}
              onCommit={(value) => updateSettings({ loadGuard: { cpuLoadPerCore: value } })}
            />
            <span className="text-muted-foreground text-xs">{gt`per core`}</span>
            <Switch
              checked={loadGuard.cpuEnabled}
              disabled={mixed || !loadGuard.enabled}
              onCheckedChange={(checked) =>
                updateSettings({ loadGuard: { cpuEnabled: Boolean(checked) } })
              }
              aria-label={gt`Wait when the processor is busy`}
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-disk").id}
        title={searchableSetting("load-guard-disk").title}
        description={gt`Free disk space on this machine's data volume, in GiB, below which new work waits.`}
        control={
          <div className="flex items-center gap-2">
            <ThresholdInput
              key={String(loadGuard.diskFreeGiB)}
              ariaLabel={gt`Disk free threshold in GiB`}
              value={loadGuard.diskFreeGiB}
              min={0}
              max={4096}
              step={1}
              disabled={mixed || !loadGuard.enabled}
              onCommit={(value) =>
                updateSettings({ loadGuard: { diskFreeGiB: Math.round(value) } })
              }
            />
            <span className="text-muted-foreground text-xs">{gt`GiB free`}</span>
            <Switch
              checked={loadGuard.diskEnabled}
              disabled={mixed || !loadGuard.enabled}
              onCheckedChange={(checked) =>
                updateSettings({ loadGuard: { diskEnabled: Boolean(checked) } })
              }
              aria-label={gt`Wait when disk space is low`}
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-helpers-here").id}
        title={searchableSetting("load-guard-helpers-here").title}
        description={gt`When a subagent or delegated task names no machine, Tess starts it on a linked machine that has the provider signed in, quota left, and room. Choose "Only when a task names it" for the machine you work at.`}
        control={
          <Select
            value={mixed ? null : loadGuard.helpersHere}
            onValueChange={(value) =>
              updateSettings({ loadGuard: { helpersHere: value as LoadGuardHelpersHere } })
            }
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Helpers here`}>
              <SelectValue>
                {(value: LoadGuardHelpersHere | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(LOAD_GUARD_HELPERS_HERE_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="always">
                {m(LOAD_GUARD_HELPERS_HERE_LABELS.always)}
              </SelectItem>
              <SelectItem hideIndicator value="whenAsked">
                {m(LOAD_GUARD_HELPERS_HERE_LABELS.whenAsked)}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["loadGuard"]}
        id={searchableSetting("load-guard-max-helpers").id}
        title={searchableSetting("load-guard-max-helpers").title}
        description={gt`Subagents and delegated tasks that may run here at once. More wait in the queue and start as others finish. 0 means no limit.`}
        control={
          <ThresholdInput
            key={String(loadGuard.maxHelpers)}
            ariaLabel={gt`Most helpers at once`}
            value={loadGuard.maxHelpers}
            min={0}
            max={MAX_LOAD_GUARD_HELPERS}
            step={1}
            disabled={mixed || !loadGuard.enabled}
            onCommit={(value) => updateSettings({ loadGuard: { maxHelpers: Math.round(value) } })}
          />
        }
      />
    </>
  );
}
