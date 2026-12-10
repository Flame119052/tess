import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getEnvironmentVoiceEngineStatus,
  restartEnvironmentVoiceEngine,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentVoiceEngineStatus,
  type TessRuntimeConfigPatch,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useSearchableSetting } from "./settingsSearch";
import { AdvancedSettings } from "./AdvancedSettings";
import { SettingsRow } from "./settingsLayout";

export function TessVoiceEngineSettings({ prepared }: { readonly prepared: PreparedConnection }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = prepared.environmentId;
  const runtime = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings
    .tessRuntime;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [status, setStatus] = useState<EnvironmentVoiceEngineStatus | null>(null);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks host process state while this settings section is open
  useEffect(() => {
    if (!canOperate) return;
    let disposed = false;
    let timer: number | undefined;
    const refresh = async () => {
      const next = await runEnvironmentSpeech(getEnvironmentVoiceEngineStatus(prepared)).catch(
        () => null,
      );
      if (!disposed) {
        setStatus(next);
        timer = window.setTimeout(() => void refresh(), next?.enabled ? 1_500 : 5_000);
      }
    };
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [canOperate, prepared]);

  const disabled = !canOperate || !canWrite || !runtime || busy;
  const visibleStatus = canOperate ? status : null;
  const save = (tessRuntime: TessRuntimeConfigPatch) => {
    setBusy(true);
    void update({ environmentId, input: { patch: { tessRuntime } } })
      .then((result) => {
        if (result._tag === "Failure") {
          toastManager.add({ type: "error", title: gt`Could not save voice engine settings` });
        }
      })
      .finally(() => setBusy(false));
  };
  const restart = () => {
    setBusy(true);
    void runEnvironmentSpeech(restartEnvironmentVoiceEngine(prepared))
      .then(setStatus)
      .catch(() => {
        toastManager.add({ type: "error", title: gt`Could not restart the voice engine` });
      })
      .finally(() => setBusy(false));
  };

  const states = {
    stopped: gt`Stopped`,
    starting: gt`Starting`,
    running: gt`Running`,
    crashed: gt`Crashed`,
  };
  return (
    <>
      <SettingsRow
        {...setting("tess-voice-engine")}
        title={gt`Voice engine on this computer`}
        description={gt`Runs Tess’s always-on listening here, using this computer’s microphone and speakers. Off uses the regular voice controls above.`}
        control={
          <Switch
            aria-label={gt`Voice engine on this computer`}
            checked={runtime?.voiceEngineEnabled ?? false}
            disabled={disabled}
            onCheckedChange={(voiceEngineEnabled) => save({ voiceEngineEnabled })}
          />
        }
      />
      {visibleStatus?.overrideAllowed && runtime ? (
        <AdvancedSettings targetIds={[]}>
          <SettingsRow
            title={gt`Custom voice engine location`}
            description={gt`Use a different copy of the voice engine on this computer. Clear it to use the built-in one.`}
            control={
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const value = new FormData(event.currentTarget).get("entrypoint");
                  if (typeof value === "string") save({ voiceEngineEntrypoint: value.trim() });
                }}
                className="flex items-center gap-2"
              >
                <Input
                  key={runtime.voiceEngineEntrypoint}
                  name="entrypoint"
                  type="text"
                  aria-label={gt`Custom voice engine location`}
                  defaultValue={runtime.voiceEngineEntrypoint}
                  maxLength={4096}
                  disabled={disabled}
                />
                <Button type="submit" size="sm" variant="outline" disabled={disabled}>
                  <T>Save</T>
                </Button>
              </form>
            }
          />
        </AdvancedSettings>
      ) : null}
      <SettingsRow
        title={gt`Voice engine status`}
        description={
          visibleStatus
            ? visibleStatus.processes
                .map(({ role, state }) =>
                  role === "engine"
                    ? gt`Listening · ${{ state: states[state] }}`
                    : gt`Voice check · ${{ state: states[state] }}`,
                )
                .join("  /  ")
            : gt`Status unavailable`
        }
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || !runtime?.voiceEngineEnabled}
            onClick={restart}
          >
            <T>Restart voice engine</T>
          </Button>
        }
      >
        {visibleStatus?.overBudget ? (
          <p className="text-sm text-muted-foreground">
            <T>The voice engine stopped because the voice memory limit was exceeded.</T>
          </p>
        ) : null}
      </SettingsRow>
    </>
  );
}
