import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ModelSelection, ProjectId } from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { resolveTessCoordinatorModelSelection } from "../../speech/useTessVoiceCoordinator";
import { useEnvironmentProviders } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { toastManager } from "../ui/toast";

const EMPTY_PROVIDERS: never[] = [];

type Target =
  | { readonly kind: "thread"; readonly shell: EnvironmentThreadShell }
  | {
      readonly kind: "new";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly projectDefault: ModelSelection | null | undefined;
    };

/**
 * Picks Tess's model. With a Tess thread it changes that thread (the server owns it); before the
 * first turn it is remembered and used when the thread is created. Either way the choice is saved
 * so a recreated Tess thread starts on it too.
 */
export function TessModelPicker({ target }: { readonly target: Target }) {
  const gt = useGT();
  const environmentId =
    target.kind === "thread" ? target.shell.environmentId : target.environmentId;
  const projectId = target.kind === "thread" ? target.shell.projectId : target.projectId;
  const settings = useEnvironmentSettings(environmentId);
  const updateTessSettings = useUpdateEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_PROVIDERS;
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    reportFailure: false,
  });

  const selection =
    target.kind === "thread"
      ? target.shell.modelSelection
      : (settings.tessModelSelection ??
        resolveTessCoordinatorModelSelection(providers, target.projectDefault));
  if (!selection) return null;

  const instanceEntries = providerInstanceEntriesFor(providers, settings, projectId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection.instanceId,
    selection.model,
  );
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);

  const save = async (next: ModelSelection) => {
    void updateTessSettings({ tessModelSelection: next });
    if (target.kind !== "thread") return;
    const result = await setModelSelection({
      environmentId,
      input: { threadId: target.shell.id, modelSelection: next },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt("Could not change Tess's model") });
    }
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={modelOptionsByInstance}
        isComposerOwned={false}
        size="sm"
        compact
        popupAlign="end"
        triggerAriaLabel={gt("Tess model")}
        onInstanceModelChange={(instanceId, model) => {
          if (instanceId === selection.instanceId && model === selection.model) return;
          void save(pickModelSelection(selection, instanceId, model));
        }}
      />
      {activeEntry ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          models={activeEntry.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          allowPromptInjectedEffort={false}
          onModelOptionsChange={(options) =>
            void save(createModelSelection(selection.instanceId, selection.model, options))
          }
        />
      ) : null}
    </div>
  );
}
