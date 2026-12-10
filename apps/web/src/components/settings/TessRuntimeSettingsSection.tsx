import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  addTessRuntimeConnector,
  authorizeTessRuntimeConnector,
  clearTessRuntimeRoleModel,
  getTessRuntimeBrain,
  listTessRuntimeConnectors,
  removeTessRuntimeConnector,
  setTessRuntimeBrain,
  setTessRuntimeConnectorEnabled,
  setTessRuntimeRoleModel,
} from "@t3tools/client-runtime/tess-runtime";
import {
  AuthSettingsWriteScope,
  TESS_HARNESS_LEAN_PROFILES,
  type TessConnectorCatalogEntry,
  type TessConnectorSummary,
  type TessRuntimeBrainCatalog,
  type TessRuntimeBrainProvider,
  type TessRuntimeRoleModelOverrideRole,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { friendlyModelName, friendlyProviderName } from "./tessFriendly";

const AUTOMATIC_BRAIN = "automatic";
const FOLLOW_BRAIN = "follow-brain";

const ROLE_ROWS: ReadonlyArray<TessRuntimeRoleModelOverrideRole> = [
  "dreaming",
  "selfImprovementScout",
  "selfImprovementResearcher",
  "selfImprovementReviewer",
  "evalJudge",
];

const roleLabel = (role: TessRuntimeRoleModelOverrideRole, gt: ReturnType<typeof useGT>) =>
  role === "dreaming"
    ? gt`Dreaming`
    : role === "selfImprovementScout"
      ? gt`Finding improvements`
      : role === "selfImprovementResearcher"
        ? gt`Researching improvements`
        : role === "selfImprovementReviewer"
          ? gt`Reviewing improvements`
          : gt`Scoring answers`;

const providerLabel = (provider: TessRuntimeBrainProvider) =>
  friendlyProviderName(provider.instanceId, provider.displayName ?? provider.driverLabel);

const modelNameOf = (provider: TessRuntimeBrainProvider | undefined, model: string) =>
  model.length === 0 ? "" : friendlyModelName(model, provider?.models ?? []);

const firstModel = (provider: TessRuntimeBrainProvider) => provider.models[0]?.id ?? "";

function notifyFailure(title: string, error: unknown) {
  toastManager.add({
    type: "error",
    title,
    description:
      error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
  });
}

export function TessRuntimeSettingsSection({
  prepared,
  area = "all",
}: {
  readonly prepared: PreparedConnection | null;
  readonly area?: "all" | "brain" | "connectors";
}) {
  const gt = useGT();
  const canManage = useEnvironmentScope(prepared?.environmentId ?? null, AuthSettingsWriteScope);
  const [catalog, setCatalog] = useState<TessRuntimeBrainCatalog | null>(null);
  const [connectors, setConnectors] = useState<{
    readonly connectors: ReadonlyArray<TessConnectorSummary>;
    readonly catalog: ReadonlyArray<TessConnectorCatalogEntry>;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [filesystemRoot, setFilesystemRoot] = useState("");

  const reload = useStableCallback(async (connection: PreparedConnection) => {
    const [nextCatalog, nextConnectors] = await Promise.all([
      getTessRuntimeBrain(connection),
      listTessRuntimeConnectors(connection),
    ]);
    setCatalog(nextCatalog);
    setConnectors(nextConnectors);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Tess runtime state when the server connection changes
  useEffect(() => {
    if (!prepared) return;
    void reload(prepared).catch((error: unknown) =>
      notifyFailure(m("Tess settings could not be loaded."), error),
    );
  }, [prepared, reload]);

  if (!prepared) {
    return (
      <SettingsSection id="tess-runtime" title={gt`Tess's models and tools`}>
        <SettingsRow
          title={gt`Not connected yet`}
          description={gt`Connect to your server to choose Tess's model and tools.`}
        />
      </SettingsSection>
    );
  }

  const act = async (key: string, title: string, work: () => Promise<unknown>) => {
    setBusy(key);
    const ok = await work().then(
      () => true,
      (error: unknown) => {
        notifyFailure(title, error);
        return false;
      },
    );
    setBusy(null);
    if (ok) await reload(prepared).catch(() => undefined);
  };

  const brainProviders =
    catalog?.providers.filter(
      (provider) => provider.enabled && provider.supported && provider.models.length > 0,
    ) ?? [];
  const roleProviders =
    catalog?.providers.filter((provider) => provider.enabled && provider.models.length > 0) ?? [];
  const selectedBrainProvider = brainProviders.find(
    (provider) => provider.instanceId === catalog?.brain.providerInstanceId,
  );
  const controlsDisabled = busy !== null || !canManage || catalog === null;

  const chooseBrainProvider = (value: string) => {
    if (!prepared) return;
    void act("brain", gt`Tess could not save the main model.`, () =>
      setTessRuntimeBrain(prepared, {
        providerMode: "subscription-cli",
        ...(value === AUTOMATIC_BRAIN ? {} : { providerInstanceId: value }),
      }),
    );
  };

  const chooseBrainModel = (model: string) => {
    if (!prepared || !catalog) return;
    void act("brain-model", gt`Tess could not save the model.`, () =>
      setTessRuntimeBrain(prepared, {
        providerMode: "subscription-cli",
        ...(catalog.brain.providerInstanceId
          ? { providerInstanceId: catalog.brain.providerInstanceId }
          : {}),
        model,
      }),
    );
  };

  const chooseRoleProvider = (role: TessRuntimeRoleModelOverrideRole, value: string) => {
    if (!prepared) return;
    if (value === FOLLOW_BRAIN) {
      void act(`role-${role}`, gt`Tess could not reset that job.`, () =>
        clearTessRuntimeRoleModel(prepared, role),
      );
      return;
    }
    const provider = roleProviders.find((candidate) => candidate.instanceId === value);
    const model = provider ? firstModel(provider) : "";
    if (!provider || !model) return;
    void act(`role-${role}`, gt`Tess could not save that job.`, () =>
      setTessRuntimeRoleModel(prepared, {
        role,
        selection: { instanceId: provider.instanceId, model },
      }),
    );
  };

  const chooseRoleModel = (
    role: TessRuntimeRoleModelOverrideRole,
    provider: TessRuntimeBrainProvider,
    model: string,
  ) => {
    if (!prepared) return;
    void act(`role-${role}`, gt`Tess could not save that model.`, () =>
      setTessRuntimeRoleModel(prepared, {
        role,
        selection: { instanceId: provider.instanceId, model },
      }),
    );
  };

  const connectorSecretKey = (entry: TessConnectorCatalogEntry) =>
    entry.presetId === "github" ? "token" : (entry.requiredSecrets[0] ?? "token");

  const connectConnector = (entry: TessConnectorCatalogEntry) => {
    const secret = secrets[entry.presetId]?.trim() ?? "";
    const secretKey = connectorSecretKey(entry);
    void act(`connect-${entry.presetId}`, gt`Tess could not connect that tool.`, () =>
      addTessRuntimeConnector(prepared, {
        presetId: entry.presetId,
        ...(entry.presetId === "filesystem" ? { filesystemRoots: [filesystemRoot.trim()] } : {}),
        ...(secret ? { secrets: { [secretKey]: secret } } : {}),
      }),
    );
  };

  const authorizeConnector = (connector: TessConnectorSummary) => {
    const key = connector.requiredSecrets[0];
    const secret = secrets[connector.id]?.trim() ?? "";
    if (!key || !secret) return;
    void act(`authorize-${connector.id}`, gt`Tess could not save that access token.`, () =>
      authorizeTessRuntimeConnector(prepared, { id: connector.id, secrets: { [key]: secret } }),
    );
  };

  const connectorDescription = (presetId: string, connected: boolean) => {
    const purpose =
      presetId === "filesystem"
        ? gt`Read and change files in a folder you choose.`
        : presetId === "github"
          ? gt`Look up your GitHub repositories, issues and pull requests.`
          : presetId === "brave-search"
            ? gt`Search the web.`
            : null;
    return purpose === null ? (connected ? undefined : gt`Not connected.`) : purpose;
  };

  const catalogRows = connectors?.catalog ?? [];
  const customConnectors =
    connectors?.connectors.filter(
      (connector) =>
        connector.presetId === undefined ||
        !catalogRows.some((entry) => entry.presetId === connector.presetId),
    ) ?? [];

  return (
    <>
      {area !== "connectors" ? (
        <>
          <SettingsSection
            id="tess-runtime-brain"
            title={gt`Tess's models`}
            description={gt`The model Tess talks with, and the models behind her background jobs.`}
          >
            <SettingsRow
              title={gt`Main model`}
              description={
                catalog?.brain.automatic
                  ? gt`Tess picks one from your signed-in accounts.`
                  : gt`Used whenever you talk to Tess.`
              }
              control={
                <div className="flex min-w-0 flex-col gap-2 @min-[34rem]/settings-row:flex-row">
                  <Select
                    value={catalog?.brain.providerInstanceId || AUTOMATIC_BRAIN}
                    disabled={controlsDisabled}
                    onValueChange={(value) => {
                      if (value) chooseBrainProvider(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Main model account`}>
                      <SelectValue>
                        {catalog?.brain.providerInstanceId
                          ? selectedBrainProvider
                            ? providerLabel(selectedBrainProvider)
                            : gt`Unavailable account`
                          : gt`Automatic`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value={AUTOMATIC_BRAIN}>{gt`Automatic`}</SelectItem>
                      {brainProviders.map((provider) => (
                        <SelectItem key={provider.instanceId} value={provider.instanceId}>
                          {providerLabel(provider)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={catalog?.brain.model ?? ""}
                    disabled={controlsDisabled || !selectedBrainProvider}
                    onValueChange={(value) => {
                      if (value) chooseBrainModel(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Main model`}>
                      <SelectValue>
                        {catalog?.brain.model
                          ? modelNameOf(selectedBrainProvider, catalog.brain.model)
                          : gt`Model`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {(selectedBrainProvider?.models ?? []).map((model) => (
                        <SelectItem key={model.id} value={model.id}>
                          {modelNameOf(selectedBrainProvider, model.id)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              }
            />
          </SettingsSection>

          <SettingsSection
            id="tess-runtime-roles"
            title={gt`Background jobs`}
            description={gt`Each job can use its own model. By default they use the main model.`}
          >
            {catalog === null ? (
              <SettingsRow title={gt`Loading…`} />
            ) : (
              ROLE_ROWS.map((role) => {
                const label = roleLabel(role, gt);
                const effective = catalog.roleModels[role];
                const provider = roleProviders.find(
                  (candidate) => candidate.instanceId === effective.providerInstanceId,
                );
                return (
                  <SettingsRow
                    key={role}
                    title={label}
                    description={
                      effective.inherited
                        ? gt`Uses the main model${{
                            model: effective.model
                              ? ` (${modelNameOf(provider, effective.model)})`
                              : "",
                          }}`
                        : gt`Uses ${{
                            provider: provider ? providerLabel(provider) : gt`another account`,
                          }}: ${{ model: modelNameOf(provider, effective.model) }}`
                    }
                    status={
                      effective.inherited ? (
                        <Badge variant="outline">{gt`Main model`}</Badge>
                      ) : (
                        <Badge variant="secondary">{gt`Custom`}</Badge>
                      )
                    }
                    control={
                      <div className="flex min-w-0 flex-col gap-2 @min-[34rem]/settings-row:flex-row">
                        <Select
                          value={effective.inherited ? FOLLOW_BRAIN : effective.providerInstanceId}
                          disabled={controlsDisabled}
                          onValueChange={(value) => {
                            if (value) chooseRoleProvider(role, value);
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`${{ role: label }} account`}>
                            <SelectValue>
                              {effective.inherited
                                ? gt`Same as main model`
                                : provider
                                  ? providerLabel(provider)
                                  : gt`Unavailable account`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="end" alignItemWithTrigger={false}>
                            <SelectItem value={FOLLOW_BRAIN}>{gt`Same as main model`}</SelectItem>
                            {roleProviders.map((candidate) => (
                              <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                                {providerLabel(candidate)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                        <Select
                          value={effective.model}
                          disabled={
                            controlsDisabled || effective.inherited || provider === undefined
                          }
                          onValueChange={(value) => {
                            if (provider && value) chooseRoleModel(role, provider, value);
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`${{ role: label }} model`}>
                            <SelectValue>
                              {effective.model ? modelNameOf(provider, effective.model) : gt`Model`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="end" alignItemWithTrigger={false}>
                            {(provider?.models ?? []).map((model) => (
                              <SelectItem key={model.id} value={model.id}>
                                {modelNameOf(provider, model.id)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    }
                  />
                );
              })
            )}
          </SettingsSection>
        </>
      ) : null}

      {area !== "brain" ? (
        <>
          <SettingsSection
            id="tess-connectors"
            title={gt`Connected tools`}
            description={gt`Apps and services Tess can use for you.`}
          >
            {catalogRows.map((entry) => {
              const existing = connectors?.connectors.find(
                (connector) =>
                  connector.presetId === entry.presetId || connector.id === entry.presetId,
              );
              const secretStateKey = existing?.id ?? entry.presetId;
              return (
                <SettingsRow
                  key={entry.presetId}
                  title={entry.label}
                  description={connectorDescription(entry.presetId, existing !== undefined)}
                  status={
                    existing ? (
                      <Badge variant={existing.enabled ? "success" : "outline"}>
                        {existing.enabled ? gt`Connected` : gt`Turned off`}
                      </Badge>
                    ) : null
                  }
                  control={
                    <div className="flex min-w-0 flex-col items-stretch gap-2 @min-[34rem]/settings-row:flex-row @min-[34rem]/settings-row:items-center">
                      {entry.presetId === "filesystem" && !existing ? (
                        <Input
                          size="sm"
                          value={filesystemRoot}
                          placeholder={gt`Folder Tess may use`}
                          aria-label={gt`Folder Tess may use`}
                          onChange={(event) => setFilesystemRoot(event.target.value)}
                        />
                      ) : null}
                      {entry.requiredSecrets.length > 0 ? (
                        <Input
                          size="sm"
                          type="password"
                          value={secrets[secretStateKey] ?? ""}
                          placeholder={gt`Access token`}
                          aria-label={gt`${{ connector: entry.label }} access token`}
                          onChange={(event) =>
                            setSecrets((current) => ({
                              ...current,
                              [secretStateKey]: event.target.value,
                            }))
                          }
                        />
                      ) : null}
                      {existing ? (
                        <>
                          {existing.authorization === "required" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={
                                busy !== null ||
                                !canManage ||
                                !(secrets[secretStateKey] ?? "").trim()
                              }
                              onClick={() => authorizeConnector(existing)}
                            >
                              {gt`Authorize`}
                            </Button>
                          ) : null}
                          <Switch
                            aria-label={gt`Enable ${{ connector: existing.label }}`}
                            checked={existing.enabled}
                            disabled={busy !== null || !canManage}
                            onCheckedChange={(enabled) =>
                              void act(
                                `connector-enabled-${existing.id}`,
                                gt`Tess could not change that tool.`,
                                () =>
                                  setTessRuntimeConnectorEnabled(prepared, {
                                    id: existing.id,
                                    enabled,
                                  }),
                              )
                            }
                          />
                          <Button
                            size="sm"
                            variant="ghost-destructive"
                            disabled={busy !== null || !canManage}
                            aria-label={gt`Disconnect ${{ connector: existing.label }}`}
                            onClick={() =>
                              void act(
                                `connector-remove-${existing.id}`,
                                gt`Tess could not disconnect that tool.`,
                                () => removeTessRuntimeConnector(prepared, { id: existing.id }),
                              )
                            }
                          >
                            {gt`Disconnect`}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            busy !== null ||
                            !canManage ||
                            (entry.presetId === "filesystem" && filesystemRoot.trim().length === 0)
                          }
                          aria-label={gt`Connect ${{ connector: entry.label }}`}
                          onClick={() => connectConnector(entry)}
                        >
                          {gt`Connect`}
                        </Button>
                      )}
                    </div>
                  }
                />
              );
            })}
            {customConnectors.map((connector) => (
              <SettingsRow
                key={connector.id}
                title={connector.label}
                description={gt`Added by you`}
                status={
                  <Badge variant={connector.enabled ? "success" : "outline"}>
                    {connector.enabled ? gt`Connected` : gt`Turned off`}
                  </Badge>
                }
                control={
                  <Button
                    size="sm"
                    variant="ghost-destructive"
                    disabled={busy !== null || !canManage}
                    aria-label={gt`Disconnect ${{ connector: connector.label }}`}
                    onClick={() =>
                      void act(
                        `connector-remove-${connector.id}`,
                        gt`Tess could not disconnect that tool.`,
                        () => removeTessRuntimeConnector(prepared, { id: connector.id }),
                      )
                    }
                  >
                    {gt`Disconnect`}
                  </Button>
                }
              />
            ))}
          </SettingsSection>

          <FoldedSettingsSection
            id="tess-lean-harnesses"
            title={gt`Coding agents Tess can run on`}
            summary={gt`Advanced`}
          >
            {TESS_HARNESS_LEAN_PROFILES.map((profile) => {
              const connected = catalog?.providers.some(
                (provider) => provider.driverKind === profile.driverKind && provider.enabled,
              );
              return (
                <SettingsRow
                  key={profile.driverKind}
                  title={profile.driverKind === "acpRegistry" ? gt`Other agents` : profile.label}
                  description={
                    profile.status === "lean"
                      ? gt`Fully supported.`
                      : gt`Works, with some limits on how closely Tess can control it.`
                  }
                  control={
                    <Badge variant={connected ? "success" : "outline"}>
                      {connected ? gt`Connected` : gt`Not connected`}
                    </Badge>
                  }
                />
              );
            })}
          </FoldedSettingsSection>
        </>
      ) : null}
    </>
  );
}
