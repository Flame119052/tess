import { useAtomValue } from "@effect/atom-react";
import {
  getEnvironmentVoiceEngineStatus,
  restartEnvironmentVoiceEngine,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type EnvironmentVoiceEngineStatus,
  type TessRuntimeConfigPatch,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";

import { AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { runSpeech } from "../voice-input/voiceDestination";
import { SettingsSection } from "./components/SettingsSection";

export function TessVoiceEngineSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const runtime = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings
    .tessRuntime;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [status, setStatus] = useState<EnvironmentVoiceEngineStatus | null>(null);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks host process state while this settings section is open
  useEffect(() => {
    if (!connection || !canOperate) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const next = await runSpeech(getEnvironmentVoiceEngineStatus(connection), abort.signal).catch(
        () => null,
      );
      if (!abort.signal.aborted) {
        setStatus(next);
        timer = setTimeout(() => void refresh(), next?.enabled ? 1_500 : 5_000);
      }
    };
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [canOperate, connection]);

  if (!connection || !runtime || !canOperate) return null;
  const disabled = !canWrite || busy;
  const save = (tessRuntime: TessRuntimeConfigPatch) => {
    setBusy(true);
    void update({ environmentId, input: { patch: { tessRuntime } } })
      .then((result) => {
        if (result._tag === "Failure") Dialog.alert(gt("Could not save voice engine settings"));
      })
      .finally(() => setBusy(false));
  };
  const restart = () => {
    setBusy(true);
    void runSpeech(restartEnvironmentVoiceEngine(connection))
      .then(setStatus)
      .catch(() => {
        Dialog.alert(gt("Could not restart the voice engine"));
      })
      .finally(() => setBusy(false));
  };
  const states = {
    stopped: gt("Stopped"),
    starting: gt("Starting"),
    running: gt("Running"),
    crashed: gt("Crashed"),
  };
  const processStatus = status?.processes
    .map(({ role, state }) =>
      role === "engine"
        ? gt("Engine · {state}", { state: states[state] })
        : gt("Grader · {state}", { state: states[state] }),
    )
    .join("  /  ");

  return (
    <SettingsSection
      title={gt("Voice engine on {environment}", { environment: label })}
      footer={
        status?.overBudget
          ? gt("The voice engine stopped because the voice memory limit was exceeded.")
          : undefined
      }
    >
      <ListToggleRow
        label={gt("Voice engine")}
        description={gt("Uses the environment host’s microphone and speakers.")}
        value={runtime.voiceEngineEnabled}
        disabled={disabled}
        onValueChange={(voiceEngineEnabled) => save({ voiceEngineEnabled })}
      />
      {status?.overrideAllowed ? (
        <AppTextInput
          key={runtime.voiceEngineEntrypoint}
          className="px-4 py-3 text-foreground"
          accessibilityLabel={gt("Voice engine entrypoint")}
          placeholder={gt("Voice engine entrypoint")}
          defaultValue={runtime.voiceEngineEntrypoint}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          maxLength={4096}
          returnKeyType="done"
          onSubmitEditing={({ nativeEvent }) =>
            save({ voiceEngineEntrypoint: nativeEvent.text.trim() })
          }
        />
      ) : null}
      <ListActionRow
        label={gt("Restart voice engine")}
        description={processStatus ?? gt("Status unavailable")}
        icon="arrow.clockwise"
        disabled={disabled || !runtime.voiceEngineEnabled}
        onPress={restart}
      />
    </SettingsSection>
  );
}
