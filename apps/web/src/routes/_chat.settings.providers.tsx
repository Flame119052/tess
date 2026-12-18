import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const singleMachineScoped =
    scope.kind === "environment" ||
    scope.kind === "checkout" ||
    (scope.kind === "project" && scope.environmentId !== null);
  if (singleMachineScoped) {
    if (!environment) {
      return (
        <p className="p-8 text-sm text-muted-foreground">
          {scope.kind === "environment"
            ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
            : gt`Connect an environment to set up its providers.`}
        </p>
      );
    }
    return (
      <ProviderSettingsPanel
        environmentId={environment.environmentId}
        // The settings scope already picks the machine; the list must not offer every machine again.
        environmentIds={[environment.environmentId]}
        {...(target.instanceId ? { instanceId: target.instanceId } : {})}
        projectIds={
          scope.kind === "project" || scope.kind === "checkout"
            ? scope.members
                .filter((member) => member.environmentId === environment.environmentId)
                .map((member) => member.id)
            : []
        }
        scoped
      />
    );
  }
  if (scope.environmentIds.length === 0) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  const projectIdsByEnvironment =
    scope.kind === "project"
      ? new Map(
          scope.environmentIds.map((envId) => [
            envId,
            scope.members
              .filter((member) => member.environmentId === envId)
              .map((member) => member.id),
          ]),
        )
      : undefined;
  return (
    <ProviderSettingsPanel
      {...(target.environmentId ? { environmentId: target.environmentId } : {})}
      environmentIds={scope.environmentIds}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      {...(projectIdsByEnvironment ? { projectIdsByEnvironment } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
