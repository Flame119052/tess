import { Link } from "@tanstack/react-router";
import { studio } from "../desk/experiment";
import { SettingsDetails } from "../desk/SettingsDetails";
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
import { SettingsRow, SettingsSection } from "./settingsLayout";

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
      ? gt`Self-improvement Scout`
      : role === "selfImprovementResearcher"
        ? gt`Self-improvement Researcher`
        : role === "selfImprovementReviewer"
          ? gt`Self-improvement Reviewer`
          : gt`Eval judge`;

const providerLabel = (provider: TessRuntimeBrainProvider) =>
  provider.displayName ?? provider.instanceId;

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
}: {
  readonly prepared: PreparedConnection | null;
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
      <SettingsSection
        id={studio ? "tess-runtime-connection" : "tess-runtime"}
        title={gt`Tess Runtime`}
      >
        <SettingsRow
          title={gt`Runtime controls`}
          description={gt`Connect to your Tess server to choose Tess's brain and connectors.`}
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
    void act("brain", gt`Tess could not save the brain.`, () =>
      setTessRuntimeBrain(prepared, {
        providerMode: "subscription-cli",
        ...(value === AUTOMATIC_BRAIN ? {} : { providerInstanceId: value }),
      }),
    );
  };

  const chooseBrainModel = (model: string) => {
    if (!prepared || !catalog) return;
    void act("brain-model", gt`Tess could not save the brain model.`, () =>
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
      void act(`role-${role}`, gt`Tess could not reset that role.`, () =>
        clearTessRuntimeRoleModel(prepared, role),
      );
      return;
    }
    const provider = roleProviders.find((candidate) => candidate.instanceId === value);
    const model = provider ? firstModel(provider) : "";
    if (!provider || !model) return;
    void act(`role-${role}`, gt`Tess could not save that role.`, () =>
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
    void act(`role-${role}`, gt`Tess could not save that role model.`, () =>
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
    void act(`connect-${entry.presetId}`, gt`Tess could not connect that connector.`, () =>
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
    void act(`authorize-${connector.id}`, gt`Tess could not save that credential.`, () =>
      authorizeTessRuntimeConnector(prepared, { id: connector.id, secrets: { [key]: secret } }),
    );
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
      <SettingsSection
        id="tess-runtime-brain"
        title={studio ? gt`Conversation` : gt`Tess Runtime & Models`}
      >
        <SettingsRow
          title={studio ? gt`Voice model` : gt`Brain`}
          description={
            studio
              ? catalog?.brain.automatic
                ? gt`Tess chooses a subscription for voice. Pinned jobs keep their own models.`
                : gt`The provider and model Tess uses when you speak.`
              : catalog?.brain.automatic
                ? gt`Automatic subscription selection. Terra roles use their own defaults unless you clear them.`
                : gt`The provider and model Tess uses for voice turns.`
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
                <SelectTrigger size="sm" aria-label={gt`Tess brain provider`}>
                  <SelectValue>
                    {catalog?.brain.providerInstanceId
                      ? selectedBrainProvider
                        ? providerLabel(selectedBrainProvider)
                        : catalog.brain.providerInstanceId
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
                <SelectTrigger size="sm" aria-label={gt`Tess brain model`}>
                  <SelectValue>{catalog?.brain.model || gt`Model`}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {(selectedBrainProvider?.models ?? []).map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsDetails label={gt`Model overrides for individual jobs`}>
          {catalog === null ? (
            <SettingsRow title={gt`Loading Tess runtime settings…`} />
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
                      ? studio
                        ? gt`Voice model · ${{ model: effective.model || gt`Not set` }}`
                        : gt`Following the brain: ${{ model: effective.model || gt`not set` }}`
                      : gt`Pinned to ${{ provider: effective.providerInstanceId }} / ${{ model: effective.model }}`
                  }
                  status={
                    effective.inherited ? (
                      <Badge variant="outline">{studio ? gt`Automatic` : gt`Brain fallback`}</Badge>
                    ) : (
                      <Badge variant="secondary">{gt`Pinned`}</Badge>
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
                        <SelectTrigger size="sm" aria-label={gt`${{ role: label }} provider`}>
                          <SelectValue>
                            {effective.inherited
                              ? studio
                                ? gt`Use voice model`
                                : gt`Follow brain`
                              : provider
                                ? providerLabel(provider)
                                : effective.providerInstanceId}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          <SelectItem value={FOLLOW_BRAIN}>
                            {studio ? gt`Use voice model` : gt`Follow brain`}
                          </SelectItem>
                          {roleProviders.map((candidate) => (
                            <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                              {providerLabel(candidate)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <Select
                        value={effective.model}
                        disabled={controlsDisabled || effective.inherited || provider === undefined}
                        onValueChange={(value) => {
                          if (provider && value) chooseRoleModel(role, provider, value);
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={gt`${{ role: label }} model`}>
                          <SelectValue>{effective.model || gt`Model`}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          {(provider?.models ?? []).map((model) => (
                            <SelectItem key={model.id} value={model.id}>
                              {model.name}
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
        </SettingsDetails>
      </SettingsSection>

      <SettingsSection
        id="tess-connectors"
        title={studio ? gt`Connected services` : gt`Tess Connectors`}
      >
        {catalogRows.map((entry) => {
          const existing = connectors?.connectors.find(
            (connector) => connector.presetId === entry.presetId || connector.id === entry.presetId,
          );
          const secretStateKey = existing?.id ?? entry.presetId;
          return (
            <SettingsRow
              key={entry.presetId}
              title={entry.label}
              description={
                existing ? entry.description : `${entry.description} ${gt`Not connected.`}`
              }
              status={
                existing ? (
                  <Badge variant={existing.enabled ? "success" : "outline"}>
                    {existing.enabled ? gt`Connected` : gt`Disabled`}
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
                      aria-label={gt`Filesystem connector root`}
                      onChange={(event) => setFilesystemRoot(event.target.value)}
                    />
                  ) : null}
                  {entry.requiredSecrets.length > 0 ? (
                    <Input
                      size="sm"
                      type="password"
                      value={secrets[secretStateKey] ?? ""}
                      placeholder={gt`Credential`}
                      aria-label={gt`${{ connector: entry.label }} credential`}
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
                            busy !== null || !canManage || !(secrets[secretStateKey] ?? "").trim()
                          }
                          onClick={() => authorizeConnector(existing)}
                        >
                          {gt`Authorise`}
                        </Button>
                      ) : null}
                      <Switch
                        aria-label={gt`Enable ${{ connector: existing.label }}`}
                        checked={existing.enabled}
                        disabled={busy !== null || !canManage}
                        onCheckedChange={(enabled) =>
                          void act(
                            `connector-enabled-${existing.id}`,
                            gt`Tess could not change that connector.`,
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
                            gt`Tess could not disconnect that connector.`,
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
            description={gt`Custom MCP connector`}
            status={
              <Badge variant={connector.enabled ? "success" : "outline"}>
                {connector.enabled ? gt`Connected` : gt`Disabled`}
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
                    gt`Tess could not disconnect that connector.`,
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

      <SettingsSection
        id="tess-lean-harnesses"
        title={studio ? gt`Provider configuration` : gt`Harness Lean Configuration`}
      >
        {studio ? (
          <SettingsRow
            title={gt`Accounts and sign-in`}
            control={
              <Link
                to="/settings/providers"
                search={true}
                className="text-sm underline underline-offset-2"
              >{gt`Open Providers`}</Link>
            }
          />
        ) : null}
        <SettingsDetails label={gt`How Tess uses each provider`}>
          {TESS_HARNESS_LEAN_PROFILES.map((profile) => {
            const enabled = catalog?.providers.some(
              (provider) => provider.driverKind === profile.driverKind && provider.enabled,
            );
            return (
              <SettingsRow
                key={profile.driverKind}
                title={profile.label}
                description={profile.detail}
                status={
                  studio ? undefined : (
                    <Badge variant={profile.status === "lean" ? "success" : "warning"}>
                      {profile.status === "lean" ? gt`Lean` : gt`Partial`}
                    </Badge>
                  )
                }
                control={
                  studio ? (
                    enabled === undefined ? null : (
                      <Badge variant="outline">{enabled ? gt`Enabled` : gt`Not enabled`}</Badge>
                    )
                  ) : (
                    <Badge variant="outline">{enabled ? gt`Connected` : gt`Not connected`}</Badge>
                  )
                }
              />
            );
          })}
        </SettingsDetails>
      </SettingsSection>
    </>
  );
}
