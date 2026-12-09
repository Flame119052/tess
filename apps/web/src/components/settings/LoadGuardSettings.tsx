import type { LoadGuardSettings } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { msg, useGT, useMessages } from "gt-react";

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

export function LoadGuardSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["loadGuard"]);
  const choice = choiceOf(settings.loadGuard);
  return (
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
              updateSettings({ loadGuard: { ...settings.loadGuard, enabled: false } });
            } else if (value === "severe" || value === "elevated") {
              updateSettings({
                loadGuard: { ...settings.loadGuard, enabled: true, pauseAt: value },
              });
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
  );
}
