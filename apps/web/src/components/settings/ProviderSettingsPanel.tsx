import { studio } from "../desk/experiment";
import { SettingsGroup } from "./SettingsGroup";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  homeOffersProviderSignIns,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { connectionErrorText, connectionStatusTitle } from "@t3tools/client-runtime/connection";
import {
  errorDisplayMessage,
  safeErrorLogAttributes,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type AcpRegistryUrlAuthAction,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProjectId,
  type ProviderCredentialSyncStatusItem,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderLifecycleDescribeResult,
  type ServerProvider,
  resolveEnvironmentMachineKind,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { accountSharingReceipt } from "./providerDelivery";
import { providerSignInSharingSettingsRoute } from "../usage/useProviderSignInSync.logic";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useContext, useRef, useState, type ReactNode } from "react";
import { msg, plural, T, useGT, useMessages, Var } from "gt-react";
import { m as resolveNow } from "../../i18n/messages";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { cn } from "../../lib/utils";
import { resolveAppModelSelectionState } from "../../modelSelection";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  EMPTY_SERVER_PROVIDERS,
  latestProviderCheckedAt,
  providerLastCheckedAtAtom,
  providerManualRefreshStampAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { peerLinkEnvironment, useProviderCredentialSyncStatus } from "../../state/peerLinks";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import {
  isProviderSettingsUpdateCandidate,
  isProviderUpdateActive,
  type ProviderSettingsUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { ProviderUpdatesAction } from "../ProviderUpdatesAction";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { ProviderRemovalDialog } from "./ProviderRemovalDialog";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ExpandableText } from "./ExpandableText";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import {
  ProviderOverview,
  type ProviderOverviewState,
  useProviderOverviewState,
} from "./ProviderOverview";
import { useSecretSources } from "./SecretSourceInput";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";
import { UsageProviderSettings } from "./UsageProviderSettings";
import {
  ProviderExternalSetupRow,
  ProviderSetupSection,
  readAntigravityAuthMethod,
} from "./ProviderSetupSection";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import { getProviderReinstallCommand } from "./providerStatus";
import { providerClients } from "./providerDriverMeta";
import { useSearchableSetting } from "./settingsSearch";
import { CompactIdleThreadsRow } from "./SettingsPanels";
import {
  backgroundActivityOverrideSettings,
  buildProviderInstanceUpdatePatch,
  durationToSeconds,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
} from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  classifyProviderEnvironmentAccess,
  compareProviderEnvironmentBaseOrder,
  isProviderSettingsEnvironmentAvailable,
  providerInstanceFieldsDropped,
  type ProviderEnvironmentAccess,
  type ProviderOperateAccess,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function providerInstanceName(instance: ProviderInstanceConfig): string {
  return (
    instance.displayName?.trim() ||
    providerClients.get(instance.driver)?.label ||
    String(instance.driver)
  );
}

async function confirmProviderInstanceRemoval(
  question: string,
  consequence = "",
): Promise<boolean> {
  const message = `${question}\n${resolveNow(msg("Its saved settings, including any custom binary path, will be removed."))}${consequence}`;
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(message, { variant: "destructive" }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

function modelListChanges(current: ReadonlyArray<string>, next: ReadonlyArray<string>) {
  const currentSet = new Set(current);
  const nextSet = new Set(next.map((model) => model.trim()).filter(Boolean));
  return [...new Set([...currentSet, ...nextSet])]
    .filter((model) => currentSet.has(model) !== nextSet.has(model))
    .map((model) => ({ model, selected: nextSet.has(model) }));
}

const PROVIDER_SETTINGS = providerClients.definitions.map((definition) => ({
  provider: definition.driverKind,
  hasDefaultInstance: definition.hasDefaultInstance !== false,
}));

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

// Subscribe only in the label so checkedAt updates and manual refreshes do not rerender the panel.
function ProviderLastChecked({ environmentId }: { environmentId: EnvironmentId }) {
  const lastCheckedAt = useAtomValue(providerLastCheckedAtAtom(environmentId));
  const lastCheckedRelative = useRelativeTimeState(lastCheckedAt);
  const gt = useGT();

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return (
      <span>
        <T>Checked unavailable</T>
      </span>
    );
  }

  return (
    <span>
      {lastCheckedRelative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="font-mono tabular-nums">
            <Var>{lastCheckedRelative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        gt`Checked ${{ time: lastCheckedRelative.value }}`
      )}
    </span>
  );
}

const providerCardHeightClassName =
  "@min-[48rem]/providers:h-[min(44rem,calc(100dvh-11rem))] @min-[48rem]/providers:min-h-[32rem]";

const providerCardColumnsClassName =
  "overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:grid-cols-[clamp(16rem,32%,19rem)_minmax(0,1fr)]";

/** What the cross-machine provider list needs from the machine whose settings are open. */
interface ProviderNavigatorView {
  readonly selectedInstanceId: ProviderInstanceId | null;
  readonly openAddDialog: (driver?: ProviderDriverKind) => void;
  readonly canAddProvider: boolean;
}

type RenderProviderNavigator = (view: ProviderNavigatorView) => ReactNode;

const NO_NAVIGATOR_ACTIONS: ProviderNavigatorView = {
  selectedInstanceId: null,
  openAddDialog: () => {},
  canAddProvider: false,
};

function ProviderListColumn({ children }: { readonly children: ReactNode }) {
  return (
    <div className="border-b border-border/60 bg-muted/10 @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0">
      <ScrollArea
        scrollFade
        chainVerticalScroll
        className={cn(
          "@min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1",
          studio && "@max-[48rem]/providers:max-h-[min(28dvh,14rem)]",
        )}
      >
        {children}
      </ScrollArea>
    </div>
  );
}

function ProviderSettingsPlaceholder({
  navigator,
  icon,
  title,
  description,
  children,
}: {
  readonly navigator?: ReactNode;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const searchableSetting = useSearchableSetting();
  const empty = (
    <Empty>
      <EmptyMedia variant="icon">{icon}</EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children ? <EmptyContent className="max-w-xl">{children}</EmptyContent> : null}
    </Empty>
  );
  return (
    <SettingsSection {...searchableSetting("providers")} variant="plain">
      <SettingsGroup
        divided={false}
        className={cn(
          providerCardHeightClassName,
          navigator
            ? providerCardColumnsClassName
            : "scrollbar-gutter-both flex overflow-x-hidden overflow-y-auto",
        )}
      >
        {navigator ? (
          <>
            <ProviderListColumn>{navigator}</ProviderListColumn>
            <div className="flex min-w-0 overflow-y-auto">{empty}</div>
          </>
        ) : (
          empty
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}

function EnvironmentUnavailablePlaceholder({
  environment,
  access,
  renderNavigator,
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<ProviderEnvironmentAccess, { kind: "editable" | "read-only" }>;
  readonly renderNavigator?: RenderProviderNavigator | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const isLoading = access.kind === "loading";
  const title = isLoading
    ? gt`Loading provider settings`
    : access.kind === "error"
      ? gt`Could not connect to this device`
      : gt`Provider settings are unavailable`;
  const description = isLoading
    ? access.reason === "permissions"
      ? gt`Checking what this session is allowed to change.`
      : gt`Waiting for ${{ environment: environment.label }}'s configuration.`
    : connectionStatusTitle(environment.connection, m);
  const error = isLoading ? null : connectionErrorText(environment.connection, m);
  // Wedged devices can remain here indefinitely; a spinner would continuously repaint.
  return (
    <ProviderSettingsPlaceholder
      navigator={renderNavigator?.(NO_NAVIGATOR_ACTIONS)}
      icon={
        <EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(environment.serverConfig)} />
      }
      title={title}
      description={description}
    >
      {error ? (
        <ExpandableText
          key={environment.environmentId}
          text={error}
          className="w-full text-left font-mono text-xs leading-relaxed text-muted-foreground"
        />
      ) : null}
    </ProviderSettingsPlaceholder>
  );
}

interface ProviderSettingsTarget {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly scoped?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  readonly projectIds?: readonly ProjectId[];
  readonly projectIdsByEnvironment?: ReadonlyMap<EnvironmentId, readonly ProjectId[]>;
}

export function ProviderSettingsPanel(target: ProviderSettingsTarget) {
  // Choosing another machine changes the route target and remounts the content below.
  const overviewState = useProviderOverviewState();
  return (
    <SettingsPageContainer className="@container/providers gap-8">
      <ProviderSettingsPanelContent
        key={`${target.environmentId ?? ""}:${target.instanceId ?? ""}`}
        target={target}
        overviewState={overviewState}
      />
    </SettingsPageContainer>
  );
}

function ProviderSettingsPanelContent({
  target,
  overviewState,
}: {
  readonly target: ProviderSettingsTarget;
  readonly overviewState: ProviderOverviewState;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const searchTargetId = useSettingsSearchTargetId();
  const options = buildProviderEnvironmentOptions(
    environments,
    primaryEnvironmentId,
    target.environmentIds,
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    target.environmentId ?? primaryEnvironmentId,
  );
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(
    target.instanceId ?? null,
  );
  // Removing a provider that lives only on another machine uses that machine's own
  // removal flow, so the dialog reports the right machine and acts there.
  const describeRemoteLifecycle = useAtomCommand(serverEnvironment.describeProviderLifecycle, {
    reportFailure: false,
  });
  const [remoteRemoval, setRemoteRemoval] = useState<{
    environmentId: EnvironmentId;
    environmentLabel: string;
    instanceId: ProviderInstanceId;
    displayName: string;
    describe: ProviderLifecycleDescribeResult | null;
    describeFailed: boolean;
  } | null>(null);
  const [machineAdd, setMachineAdd] = useState<{
    environmentId: EnvironmentId;
    environmentLabel: string;
    driver?: ProviderDriverKind;
  } | null>(null);
  const removeOnMachine = (
    machine: EnvironmentId,
    machineLabel: string,
    instanceId: ProviderInstanceId,
    displayName: string,
  ) => {
    setRemoteRemoval({
      environmentId: machine,
      environmentLabel: machineLabel,
      instanceId,
      displayName,
      describe: null,
      describeFailed: false,
    });
    void describeRemoteLifecycle({ environmentId: machine, input: { instanceId } }).then(
      (result) => {
        setRemoteRemoval((current) =>
          current === null || current.environmentId !== machine || current.instanceId !== instanceId
            ? current
            : result._tag === "Success"
              ? { ...current, describe: result.value }
              : { ...current, describeFailed: true },
        );
      },
    );
  };
  const targetEnvironmentMissing =
    target.environmentId !== undefined &&
    selectedEnvironmentId === target.environmentId &&
    !options.some((environment) => environment.environmentId === target.environmentId);
  const effectiveEnvironmentId =
    target.scoped || targetEnvironmentMissing
      ? target.environmentId
      : resolveSelectedProviderEnvironmentId(options, selectedEnvironmentId, primaryEnvironmentId);
  const selectedEnvironment =
    options.find((environment) => environment.environmentId === effectiveEnvironmentId) ?? null;
  const selectedEnvironmentCanRenderSettings =
    selectedEnvironment !== null &&
    isProviderSettingsEnvironmentAvailable({
      connectionPhase: selectedEnvironment.connection.phase,
      hasServerConfig: selectedEnvironment.serverConfig !== null,
    });
  const searchableEnvironmentId = options
    .filter((environment) =>
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    )
    .toSorted((left, right) =>
      compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId;
  let searchRedirectEnvironmentId: EnvironmentId | undefined;
  {
    if (
      !target.scoped &&
      (searchTargetId === searchableSetting("provider-health-check-interval").id ||
        searchTargetId === searchableSetting("usage-providers").id) &&
      !selectedEnvironmentCanRenderSettings &&
      searchableEnvironmentId !== undefined
    ) {
      searchRedirectEnvironmentId = searchableEnvironmentId;
    }
  }
  if (
    searchRedirectEnvironmentId !== undefined &&
    searchRedirectEnvironmentId !== selectedEnvironmentId
  ) {
    setSelectedEnvironmentId(searchRedirectEnvironmentId);
    setSelectedInstanceId(null);
  }
  const handleNavigatorSelect = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => {
    if (environmentId !== effectiveEnvironmentId) {
      // Another machine's settings remount the list; put focus back on the chosen account.
      overviewState.requestSelectionFocus();
      if (target.scoped) {
        // The same link Usage opens, so the settings scope follows the chosen machine.
        void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
        return;
      }
      setSelectedEnvironmentId(environmentId);
    }
    setSelectedInstanceId(instanceId);
  };
  const renderNavigator: RenderProviderNavigator | undefined =
    options.length === 0
      ? undefined
      : (view) => (
          <ProviderOverview
            state={overviewState}
            environmentIds={options.map((environment) => environment.environmentId)}
            selected={
              effectiveEnvironmentId === undefined || effectiveEnvironmentId === null
                ? null
                : {
                    environmentId: effectiveEnvironmentId,
                    // A loading machine reports no selection; keep the chosen account's group open.
                    instanceId: selectedInstanceId ?? view.selectedInstanceId,
                  }
            }
            onSelect={handleNavigatorSelect}
            onAddProvider={(driver, environmentId) => {
              if (environmentId === undefined || environmentId === effectiveEnvironmentId) {
                view.openAddDialog(driver);
                return;
              }
              const environment = options.find((option) => option.environmentId === environmentId);
              setMachineAdd({
                environmentId,
                environmentLabel: environment?.label ?? String(environmentId),
                ...(driver ? { driver } : {}),
              });
            }}
            onRemoveOnMachine={removeOnMachine}
            canAddProvider={view.canAddProvider}
          />
        );

  return (
    <>
      {targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          navigator={renderNavigator?.(NO_NAVIGATOR_ACTIONS)}
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={gt`Device unavailable`}
          description={gt`Reconnect this device to set up its provider, or select another device.`}
        />
      ) : null}
      {options.length === 0 && !targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={isReady ? gt`No connected devices` : gt`Loading devices`}
          description={
            isReady
              ? gt`Connect an execution environment before configuring providers.`
              : gt`Reading connected execution environments.`
          }
        />
      ) : null}

      {selectedEnvironment ? (
        <RemoteSessionGatedProviderSettings
          key={selectedEnvironment.environmentId}
          environment={selectedEnvironment}
          renderNavigator={renderNavigator}
          onSelectInstance={(instanceId) => {
            if (instanceId !== null) {
              handleNavigatorSelect(selectedEnvironment.environmentId, instanceId);
              return;
            }
            const { pathname, search } = router.latestLocation;
            if (
              target.scoped &&
              target.instanceId &&
              target.instanceId === selectedInstanceId &&
              pathname === "/settings/providers" &&
              search.instanceId === target.instanceId &&
              (!search.environmentId || search.environmentId === selectedEnvironment.environmentId)
            ) {
              void navigate({
                to: "/settings/providers",
                search: { instanceId: undefined },
                replace: true,
              });
            }
            setSelectedInstanceId(null);
          }}
          targetInstanceId={selectedInstanceId ?? undefined}
          projectIds={
            target.projectIdsByEnvironment?.get(selectedEnvironment.environmentId) ??
            target.projectIds ??
            []
          }
        />
      ) : null}
      {remoteRemoval === null ? null : (
        <ProviderRemovalDialog
          open
          environmentId={remoteRemoval.environmentId}
          environmentLabel={remoteRemoval.environmentLabel}
          instanceId={remoteRemoval.instanceId}
          displayName={remoteRemoval.displayName}
          describe={remoteRemoval.describe}
          describeFailed={remoteRemoval.describeFailed}
          onOpenChange={(open) => {
            if (!open) setRemoteRemoval(null);
          }}
          onRemoved={() => setRemoteRemoval(null)}
        />
      )}
      {machineAdd === null ? null : (
        <AddProviderInstanceDialog
          open
          opensAccount
          environmentId={machineAdd.environmentId}
          environmentLabel={machineAdd.environmentLabel}
          {...(machineAdd.driver ? { initialDriver: machineAdd.driver } : {})}
          onOpenChange={(open) => {
            if (!open) setMachineAdd(null);
          }}
          onCreated={(instanceId) => {
            const environmentId = machineAdd.environmentId;
            setMachineAdd(null);
            handleNavigatorSelect(environmentId, instanceId);
          }}
        />
      )}
    </>
  );
}

interface ProviderNavigatorProps {
  readonly renderNavigator?: RenderProviderNavigator | undefined;
  /** Given with renderNavigator: the parent owns which account is open. */
  readonly onSelectInstance?: ((instanceId: ProviderInstanceId | null) => void) | undefined;
}

function RemoteSessionGatedProviderSettings({
  environment,
  renderNavigator,
  onSelectInstance,
  targetInstanceId,
  projectIds,
}: ProviderNavigatorProps & {
  readonly environment: EnvironmentPresentation;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  const operateAccess = resolveRemoteOperateAccess({
    session: sessionState.data,
    isPending: sessionState.isPending,
    hasError: sessionState.hasError,
  });
  return (
    <AccessGatedProviderSettings
      environment={environment}
      operateAccess={operateAccess}
      renderNavigator={renderNavigator}
      onSelectInstance={onSelectInstance}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

function AccessGatedProviderSettings({
  environment,
  operateAccess,
  renderNavigator,
  onSelectInstance,
  targetInstanceId,
  projectIds,
}: ProviderNavigatorProps & {
  readonly environment: EnvironmentPresentation;
  readonly operateAccess: ProviderOperateAccess;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess,
  });
  if (access.kind !== "editable" && access.kind !== "read-only") {
    return (
      <EnvironmentUnavailablePlaceholder
        environment={environment}
        access={access}
        renderNavigator={renderNavigator}
      />
    );
  }
  return (
    <EnvironmentProviderSettings
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      readOnly={access.kind === "read-only"}
      renderNavigator={renderNavigator}
      onSelectInstance={onSelectInstance}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

const NO_PROJECT_IDS: readonly ProjectId[] = [];
const NO_FAVORITES: UnifiedSettings["favorites"] = [];

export function EnvironmentProviderSettings({
  environmentId,
  environmentLabel,
  readOnly = false,
  renderNavigator,
  onSelectInstance,
  targetInstanceId,
  projectIds = NO_PROJECT_IDS,
}: ProviderNavigatorProps & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds?: readonly ProjectId[];
  readonly readOnly?: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  // A policy that allows no provider leaves nothing to add.
  const canAddProvider =
    !readOnly && managedPolicy?.limits?.providers?.allowedDrivers?.length !== 0;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canRefreshProviders = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const updateModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const toggleModelFavorite = useToggleEnvironmentModelFavorite(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const credentialSyncStatus = useProviderCredentialSyncStatus(environmentId);
  const credentialSyncByInstance = new Map(
    credentialSyncStatus.map((item) => [item.instanceId, item]),
  );
  const pushSignIn = useAtomCommand(peerLinkEnvironment.pushSignInToLinkedMachine, {
    label: "send one provider sign-in to approved machines",
    reportFailure: false,
  });
  const shareAccount = async (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const list = await Effect.runPromise(
      AtomRegistry.getResult(registry, peerLinkEnvironment.list({ environmentId, input: {} }), {
        suspendOnWaiting: true,
      }).pipe(
        Effect.timeout("6 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
    const approved =
      list?.links.filter(
        (link) =>
          (link.providerLoginSync === true ||
            homeOffersProviderSignIns(settings, environmentId, link.environmentId)) &&
          !link.relinkRequired &&
          link.status !== "expired" &&
          link.access === "full-access",
      ) ?? [];
    if (approved.length === 0) {
      toastManager.add({
        type: "info",
        title: gt`Account sharing saved`,
        description: list
          ? gt`Choose a destination in Provider sign-ins to start syncing.`
          : gt`Couldn’t check approved machines. Open Provider sign-ins to retry.`,
      });
      return;
    }
    const results = await Promise.all(
      approved.map(async (link) => {
        const machine = link.label;
        if (link.status !== "reachable") return { machine, result: null };
        const attempt = await pushSignIn({
          environmentId,
          input: { targetEnvironmentId: link.environmentId, instanceId, driver },
        });
        return {
          machine,
          result:
            attempt._tag === "Success" && !isAtomCommandInterrupted(attempt)
              ? attempt.value
              : undefined,
        };
      }),
    );
    const receipt = accountSharingReceipt(gt, results, environmentLabel);
    toastManager.add({
      ...receipt,
      ...(receipt.type === "error"
        ? {
            actionProps: {
              children: gt`Manage sign-ins`,
              onClick: () => void navigate(providerSignInSharingSettingsRoute),
            },
          }
        : {}),
    });
  };
  const removeProviderFromLinkedCommand = useAtomCommand(
    peerLinkEnvironment.removeProviderFromLinkedMachines,
    { label: "remove provider sign-in from linked machines" },
  );
  const serverProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  // Hide overrides on older servers that silently ignore providerInstances patches.
  const supportsProjectProviderOverrides = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectProviderInstanceOverrides === true,
  );
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const acceptAcpRegistryUrlAuth = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, {
    reportFailure: false,
  });
  const describeProviderLifecycle = useAtomCommand(serverEnvironment.describeProviderLifecycle, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [addInstance, setAddInstance] = useState<{ initialDriver?: ProviderDriverKind } | null>(
    null,
  );
  const [removalTarget, setRemovalTarget] = useState<{
    instanceId: ProviderInstanceId;
    displayName: string;
    describe: ProviderLifecycleDescribeResult | null;
    describeFailed: boolean;
  } | null>(null);
  const [localSelectedInstanceId, setLocalSelectedInstanceId] = useState<ProviderInstanceId | null>(
    targetInstanceId ?? null,
  );
  const selectedInstanceId = onSelectInstance
    ? (targetInstanceId ?? null)
    : localSelectedInstanceId;
  const selectInstance = onSelectInstance ?? setLocalSelectedInstanceId;
  const [updatingProviderInstanceIds, setUpdatingProviderInstanceIds] = useState<
    ReadonlySet<ProviderInstanceId>
  >(() => new Set());
  const refreshingRef = useRef(false);
  const updatingInstanceIdsRef = useRef<Set<ProviderInstanceId>>(new Set());

  const acceptUrlAuthentication = useStableCallback(
    (instanceId: ProviderInstanceId, action: AcpRegistryUrlAuthAction) => {
      void acceptAcpRegistryUrlAuth({
        environmentId,
        input: { instanceId, elicitationId: action.elicitationId },
      }).then((result) => {
        if (result._tag === "Success" && !result.value.accepted) {
          toastManager.add({
            type: "warning",
            title: gt`Authentication request expired`,
            description: gt`Refresh the provider and start the authentication flow again.`,
          });
          return;
        }
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not continue authentication`,
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, resolveNow) ?? error.message)
                : gt`The authentication request expired.`,
          });
        }
      });
    },
  );

  const visibleProviderSettings = PROVIDER_SETTINGS.filter(
    (providerSettings) =>
      providerSettings.provider !== "cursor" ||
      serverProviders.some(
        (provider) =>
          provider.instanceId === defaultInstanceIdForDriver(ProviderDriverKind.make("cursor")),
      ),
  );
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const providerHealthPreset = getBackgroundActivityPresetSettings(
    resolvedBackgroundActivity.profile,
  ).providerHealthRefreshInterval;
  const providerHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const defaultProviderHealthRefreshIntervalSeconds = durationToSeconds(providerHealthPreset);

  const refreshProviders = () => {
    if (refreshingRef.current || !readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    const refreshedEnvironmentId = environmentId;
    void (async () => {
      const result = await refreshServerProviders({
        environmentId: refreshedEnvironmentId,
        input: { refreshModels: true, reloadSecrets: true },
      });
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      if (result._tag === "Success") {
        const serverCheckedAt = latestProviderCheckedAt(
          registry.get(serverEnvironment.providersValueAtom(refreshedEnvironmentId)) ??
            EMPTY_SERVER_PROVIDERS,
        );
        registry.set(providerManualRefreshStampAtom(refreshedEnvironmentId), {
          refreshedAt: new Date().toISOString(),
          serverCheckedAt,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        console.warn("Failed to refresh providers", {
          operation: "refresh-providers",
          environmentId: refreshedEnvironmentId,
          ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
        });
      }
    })();
  };

  const runProviderUpdate = useStableCallback(
    async (
      candidate: Pick<ProviderSettingsUpdateCandidate, "driver" | "instanceId">,
      targetVersion?: string,
    ) => {
      if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
      // Guard re-entry with a ref; deferred state updates cannot gate dispatch.
      if (updatingInstanceIdsRef.current.has(candidate.instanceId)) {
        return;
      }
      updatingInstanceIdsRef.current.add(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => new Set(previous).add(candidate.instanceId));

      const result = await updateProvider({
        environmentId,
        input: {
          provider: candidate.driver,
          instanceId: candidate.instanceId,
          ...(targetVersion ? { targetVersion } : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update ${{ provider: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver }}`,
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, resolveNow) ?? error.message)
                : gt`The provider update command could not be started.`,
          }),
        );
      }
      updatingInstanceIdsRef.current.delete(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => {
        if (!previous.has(candidate.instanceId)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(candidate.instanceId);
        return next;
      });
    },
  );

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    /** Undefined for a default slot the user never configured. */
    readonly explicitInstance: ProviderInstanceConfig | undefined;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const rows: InstanceRow[] = [];
  const removedInstanceIds = new Set<string>(settings.removedProviderInstanceIds ?? []);
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver =
      explicitInstance !== undefined && explicitInstance.driver !== driver;
    const isDirty = explicitInstance !== undefined;
    const hasDefaultSlot = providerSettings.hasDefaultInstance || explicitInstance !== undefined;
    if (
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      !removedInstanceIds.has(defaultInstanceId) &&
      (driver === "codex" ||
        driver === "claudeAgent" ||
        isDirty ||
        resolveProviderInstanceEnabled(explicitInstance ?? { driver }) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({
        instanceId: defaultInstanceId,
        explicitInstance,
        driver,
        isDefault: true,
        isDirty,
      });
    }
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId || removedInstanceIds.has(id)) continue;
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      if (removedInstanceIds.has(id)) continue;
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }

  const targetInstanceMissing =
    targetInstanceId !== undefined &&
    selectedInstanceId === targetInstanceId &&
    !rows.some((row) => row.instanceId === targetInstanceId);
  const active = new Set(serverProviders.filter((p) => p.enabled).map((p) => p.instanceId));
  const firstActive = renderNavigator && rows.find((row) => active.has(row.instanceId));
  const selectedRow =
    rows.find((row) => row.instanceId === selectedInstanceId) ??
    (targetInstanceMissing ? null : (firstActive ?? rows[0] ?? null));

  const persistInstance = async (
    instanceId: ProviderInstanceId,
    next: ProviderInstanceConfig,
    textGenerationModelSelection?: Parameters<
      typeof buildProviderInstanceUpdatePatch
    >[0]["textGenerationModelSelection"],
  ) => {
    const { providerInstances: _providerInstances, ...patch } = buildProviderInstanceUpdatePatch({
      settings,
      instanceId,
      instance: next,
      textGenerationModelSelection,
    });
    const result = await persistProviderInstance(
      { operation: "upsert", instanceId, instance: next },
      patch,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update provider instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
      });
      return false;
    }
    if (
      result._tag === "Success" &&
      (providerInstanceFieldsDropped(next, result.value.providerInstances?.[instanceId]) ||
        (next.syncToLinkedMachines !== undefined &&
          next.syncToLinkedMachines !==
            settings.providerInstances?.[instanceId]?.syncToLinkedMachines &&
          result.value.providerInstances?.[instanceId]?.syncToLinkedMachines !==
            next.syncToLinkedMachines))
    ) {
      toastManager.add({
        type: "error",
        title: gt`Could not update provider instance`,
        description: gt`This environment does not support this setting. Update Tess on it.`,
      });
      return false;
    }
    return result._tag === "Success" && !isAtomCommandInterrupted(result);
  };

  const updateInstance = useStableCallback(
    (
      instanceId: ProviderInstanceId,
      previous: ProviderInstanceConfig,
      next: ProviderInstanceConfig,
    ) => {
      const isDisabling = next.enabled === false && resolveProviderInstanceEnabled(previous);
      const shouldClearTextGen =
        isDisabling &&
        resolveAppModelSelectionState(settings, serverProviders).instanceId === instanceId &&
        readEnvironmentScope(environmentId, AuthSettingsWriteScope);
      return persistInstance(
        instanceId,
        next,
        shouldClearTextGen ? DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection : undefined,
      );
    },
  );

  const enableInstance = useStableCallback(
    (instanceId: ProviderInstanceId, next: ProviderInstanceConfig) =>
      persistInstance(instanceId, next),
  );

  const clearRemovedSelection = useStableCallback((removed: ProviderInstanceId) => {
    if (selectedInstanceId === removed) selectInstance(null);
  });

  const deleteInstance = useStableCallback(
    async (instanceId: ProviderInstanceId, instance: ProviderInstanceConfig) => {
      setRemovalTarget({
        instanceId,
        displayName: providerInstanceName(instance),
        describe: null,
        describeFailed: false,
      });
      const result = await describeProviderLifecycle({ environmentId, input: { instanceId } });
      setRemovalTarget((current) =>
        current === null || current.instanceId !== instanceId
          ? current
          : result._tag === "Success"
            ? { ...current, describe: result.value }
            : { ...current, describeFailed: true },
      );
    },
  );

  // This reaches other machines, so it asks first and reports how many it changed.
  const removeFromLinkedMachines = useStableCallback(async (instanceId: ProviderInstanceId) => {
    const instance = settings.providerInstances?.[instanceId];
    const provider = instance
      ? providerInstanceName(instance)
      : (serverProviders.find((candidate) => candidate.instanceId === instanceId)?.displayName ??
        String(instanceId));
    const confirmed = await settlePromise(() =>
      ensureLocalApi().dialogs.confirm(
        `${gt`Remove the ${{ provider }} sign-in that ${{ machine: environmentLabel }} copied to your linked machines?`}\n${gt`Only copies sent from here are removed. Sign-ins made on those machines stay.`}`,
        { variant: "destructive" },
      ),
    );
    if (confirmed._tag !== "Success" || !confirmed.value) return;
    const result = await removeProviderFromLinkedCommand({ environmentId, input: { instanceId } });
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not remove the copied sign-ins`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`Check the linked machines’ connections and retry.`,
      });
      return;
    }
    const removed = result.value.removedFromMachines;
    toastManager.add({
      type: removed > 0 ? "success" : "info",
      title:
        removed > 0
          ? gt`Removed the copied ${{ provider }} sign-in from ${{ count: removed }} machines`
          : gt`No linked machine held a ${{ provider }} sign-in copied from here`,
    });
  });

  const resetDefaultInstance = useStableCallback(async (driverKind: ProviderDriverKind) => {
    const instanceId = defaultInstanceIdForDriver(driverKind);
    const instance = settings.providerInstances?.[instanceId] ?? { driver: driverKind };
    const turnsOff =
      resolveProviderInstanceEnabled(instance) &&
      !resolveProviderInstanceEnabled({ driver: driverKind });
    const confirmed = await confirmProviderInstanceRemoval(
      gt`Reset the ${{ provider: providerInstanceName(instance) }} provider to its defaults?`,
      turnsOff ? ` ${gt`It will also be turned off.`}` : "",
    );
    if (!confirmed) return;
    const result = await persistProviderInstance({ operation: "reset", instanceId });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not reset provider instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
      });
    }
  });

  const writeProjectOverride = useStableCallback(
    (instanceId: ProviderInstanceId, next: boolean | undefined) => {
      updateSettings({
        projectSettingsOverrides: buildProviderInstanceOverridePatch(
          settings,
          projectIds,
          instanceId,
          next,
        ),
      });
    },
  );

  const stableUpdateModelPreferences = useStableCallback(updateModelPreferences);
  const stableToggleModelFavorite = useStableCallback(toggleModelFavorite);
  const actions: ProviderInstanceRowActions = {
    acceptUrlAuthentication,
    runProviderUpdate,
    updateInstance,
    enableInstance,
    deleteInstance,
    resetDefaultInstance,
    writeProjectOverride,
    updateModelPreferences: stableUpdateModelPreferences,
    toggleModelFavorite: stableToggleModelFavorite,
    selectInstance,
    receivingSource:
      settings.homeEnvironmentIds.length > 0 && !settings.homeEnvironmentIds.includes(environmentId)
        ? settings.providerSignInSource
        : undefined,
    credentialSyncStatusFor: (id) => credentialSyncByInstance.get(id),
    removeFromLinkedMachines: (id) => {
      void removeFromLinkedMachines(id);
    },
    shareAccount: (id, driver) => {
      void shareAccount(id, driver);
    },
  };
  // resolveModelPreferences falls back to a fresh `[]`; keep it stable for the rows.
  const favorites = settings.favorites.length > 0 ? settings.favorites : NO_FAVORITES;

  const representativeProjectId = projectIds[0];
  const renderProviderInstance = (row: InstanceRow, mode: "list" | "editor") => {
    const showProjectOverride =
      representativeProjectId !== undefined && supportsProjectProviderOverrides;
    return (
      <ProviderInstanceRow
        key={row.instanceId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={row.instanceId}
        driver={row.driver}
        explicitInstance={row.explicitInstance}
        isDefault={row.isDefault}
        isDirty={row.isDirty === true}
        mode={mode}
        selected={mode === "list" && selectedRow?.instanceId === row.instanceId}
        readOnly={readOnly}
        canWriteSettings={canWriteSettings}
        liveProvider={serverProviders.find((candidate) => candidate.instanceId === row.instanceId)}
        isUpdateDispatching={updatingProviderInstanceIds.has(row.instanceId)}
        showProjectOverride={showProjectOverride}
        projectOverrideValue={
          showProjectOverride
            ? settings.projectSettingsOverrides[representativeProjectId]?.providerInstances?.[
                row.instanceId
              ]?.enabled
            : undefined
        }
        projectOverrideEffectiveEnabled={
          showProjectOverride
            ? resolveProjectProviderInstanceEnabled(
                settings,
                representativeProjectId,
                row.instanceId,
              )
            : false
        }
        modelPreferences={settings.providerModelPreferences?.[row.instanceId]}
        favorites={favorites}
        actions={actions}
      />
    );
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("providers")}
        variant="plain"
        titleAction={
          canAddProvider ? (
            <Button size="xs" variant="ghost-muted" onClick={() => setAddInstance({})}>
              <PlusIcon />
              <T>Add provider</T>
            </Button>
          ) : null
        }
        headerAction={
          // The ghost button's padding would inset its label, so pull the text to the card edge.
          <div className="-me-2 flex min-w-0 flex-wrap items-center gap-1">
            <Button
              size="xs"
              variant="outline"
              onClick={() => void navigate(providerSignInSharingSettingsRoute)}
            >{gt`Provider sign-ins`}</Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void navigate({ to: "/usage", hash: "limits" })}
            >{gt`Usage limits`}</Button>
            <ProviderUpdatesAction />
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={isRefreshingProviders || !canRefreshProviders}
                  aria-busy={isRefreshingProviders}
                  onClick={() => void refreshProviders()}
                >
                  <RefreshIcon refreshing={isRefreshingProviders} />
                  <span className="sr-only">
                    <T>Refresh provider status</T>
                  </span>
                  <span className="hidden min-w-0 truncate @min-[42rem]/providers:inline">
                    {isRefreshingProviders ? (
                      gt`Refreshing providers`
                    ) : (
                      <ProviderLastChecked environmentId={environmentId} />
                    )}
                  </span>
                </Button>
              }
              label={
                <>
                  <T>Refresh provider status</T>
                </>
              }
            />
          </div>
        }
      >
        {readOnly ? (
          <SettingsGroup divided={false} className="overflow-hidden">
            <SettingsRow
              title={gt`Limited permissions`}
              description={gt`This session can view ${{ environment: environmentLabel }}'s providers but can't change their settings.`}
            />
          </SettingsGroup>
        ) : null}
        <SettingsGroup
          divided={false}
          className={cn(providerCardHeightClassName, providerCardColumnsClassName)}
        >
          <ProviderListColumn>
            {renderNavigator ? (
              renderNavigator({
                selectedInstanceId: selectedRow?.instanceId ?? null,
                openAddDialog: (driver) => setAddInstance(driver ? { initialDriver: driver } : {}),
                canAddProvider,
              })
            ) : (
              <div className="divide-y divide-border/50">
                {rows.map((row) => renderProviderInstance(row, "list"))}
              </div>
            )}
          </ProviderListColumn>

          <div data-provider-detail className="min-w-0 @min-[48rem]/providers:min-h-0">
            {selectedRow ? (
              <ScrollArea scrollFade chainVerticalScroll className="@min-[48rem]/providers:h-full">
                {/* Flat sections run dividers edge to edge and inset text like the list beside them. */}
                <div className="space-y-6 py-4">
                  {renderProviderInstance(selectedRow, "editor")}
                </div>
              </ScrollArea>
            ) : (
              <div className="p-6 text-sm text-muted-foreground">
                {targetInstanceMissing
                  ? gt`This provider instance is no longer available on this device.`
                  : gt`No providers configured.`}
              </div>
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>

      <UsageProviderSettings
        key={environmentId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        readOnly={readOnly}
      />

      {/* The server drops text generators under a provider allow-list. */}
      {managedPolicy?.limits?.providers?.allowedDrivers === undefined ? (
        <TextGeneratorsSettings
          key={`text-generators:${environmentId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providers={serverProviders}
          readOnly={readOnly}
        />
      ) : null}

      <SettingsSection title={gt`Advanced`}>
        <SettingsRow
          id={searchableSetting("provider-health-check-interval").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {searchableSetting("provider-health-check-interval").title}
              <PolicyTooltip>
                {gt`This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.`}
              </PolicyTooltip>
            </span>
          }
          description={gt`Refresh provider status, versions, and models in the background. Set to 0 to disable.`}
          resetAction={
            providerHealthRefreshIntervalSeconds !== defaultProviderHealthRefreshIntervalSeconds ? (
              <span
                inert={!canWriteSettings}
                className={!canWriteSettings ? "opacity-50" : undefined}
              >
                <SettingResetButton
                  ariaLabel={gt`Reset provider health check interval to default`}
                  onClick={() =>
                    updateSettings(
                      backgroundActivityOverrideSettings(
                        settings.backgroundActivity,
                        resolvedBackgroundActivity,
                        { providerHealthRefreshInterval: undefined },
                      ),
                    )
                  }
                />
              </span>
            ) : null
          }
          control={
            <div
              inert={!canWriteSettings}
              aria-disabled={!canWriteSettings || undefined}
              className={cn(
                "flex shrink-0 items-center gap-2",
                !canWriteSettings && "opacity-50 select-none",
              )}
            >
              <IntervalSecondsField
                labels={{
                  decrease: gt`Decrease provider health check interval`,
                  input: gt`Provider health check interval in seconds`,
                  increase: gt`Increase provider health check interval`,
                }}
                value={providerHealthRefreshIntervalSeconds}
                min={0}
                step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                onCommit={(seconds, options) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(
                      settings.backgroundActivity,
                      resolvedBackgroundActivity,
                      { providerHealthRefreshInterval: Duration.seconds(seconds) },
                    ),
                    options,
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {gt`${plural(
                  { count: providerHealthRefreshIntervalSeconds },
                  { one: "second", other: "seconds" },
                )}`}
              </span>
            </div>
          }
        />
        <CompactIdleThreadsRow />
      </SettingsSection>

      {addInstance && !readOnly ? (
        <AddProviderInstanceDialog
          {...addInstance}
          open
          opensAccount
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          onOpenChange={(open) => {
            if (!open) setAddInstance(null);
          }}
          onCreated={selectInstance}
        />
      ) : null}
      {removalTarget === null ? null : (
        <ProviderRemovalDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={removalTarget.instanceId}
          displayName={removalTarget.displayName}
          describe={removalTarget.describe}
          describeFailed={removalTarget.describeFailed}
          onOpenChange={(open) => {
            if (!open) setRemovalTarget(null);
          }}
          onRemoved={() => clearRemovedSelection(removalTarget.instanceId)}
        />
      )}
    </>
  );
}

interface ProviderInstanceRowActions {
  readonly acceptUrlAuthentication: (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction,
  ) => void;
  readonly runProviderUpdate: (
    candidate: Pick<ProviderSettingsUpdateCandidate, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly enableInstance: (
    instanceId: ProviderInstanceId,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly deleteInstance: (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => Promise<void>;
  readonly resetDefaultInstance: (driverKind: ProviderDriverKind) => Promise<void>;
  readonly writeProjectOverride: (
    instanceId: ProviderInstanceId,
    next: boolean | undefined,
  ) => void;
  readonly updateModelPreferences: ReturnType<typeof useUpdateEnvironmentModelPreferences>;
  readonly toggleModelFavorite: ReturnType<typeof useToggleEnvironmentModelFavorite>;
  readonly selectInstance: (instanceId: ProviderInstanceId) => void;
  readonly receivingSource: UnifiedSettings["providerSignInSource"] | undefined;
  readonly credentialSyncStatusFor: (
    instanceId: ProviderInstanceId,
  ) => ProviderCredentialSyncStatusItem | undefined;
  readonly removeFromLinkedMachines: (instanceId: ProviderInstanceId) => void;
  readonly shareAccount: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => void;
}

const NO_MODELS: ReadonlyArray<string> = [];

/** Stable props let this boundary return cached cards even when settings rebuild parent row elements. */
function ProviderInstanceRow({
  environmentId,
  environmentLabel,
  instanceId,
  driver,
  explicitInstance,
  isDefault,
  isDirty,
  mode,
  selected,
  readOnly,
  canWriteSettings,
  liveProvider,
  isUpdateDispatching,
  showProjectOverride,
  projectOverrideValue,
  projectOverrideEffectiveEnabled,
  modelPreferences,
  favorites,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly isDefault: boolean;
  readonly isDirty: boolean;
  readonly mode: "list" | "editor";
  readonly selected: boolean;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly liveProvider: ServerProvider | undefined;
  readonly isUpdateDispatching: boolean;
  readonly showProjectOverride: boolean;
  readonly projectOverrideValue: boolean | undefined;
  readonly projectOverrideEffectiveEnabled: boolean;
  readonly modelPreferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly favorites: UnifiedSettings["favorites"];
  readonly actions: ProviderInstanceRowActions;
}) {
  const gt = useGT();
  const allProjects = useProjects();
  const secretSources = useSecretSources(environmentId);
  const acpProjects =
    mode === "editor" && liveProvider?.driver === "acpRegistry"
      ? allProjects.filter((project) => project.environmentId === environmentId)
      : undefined;
  const instance = explicitInstance ?? { driver };
  const driverOption = providerClients.get(driver);
  const updateCandidate =
    liveProvider !== undefined &&
    (isProviderSettingsUpdateCandidate(liveProvider) ||
      getProviderReinstallCommand(liveProvider) !== null)
      ? liveProvider
      : undefined;
  const isInstanceUpdateRunning =
    isUpdateDispatching || (liveProvider !== undefined && isProviderUpdateActive(liveProvider));
  const hiddenModels = modelPreferences?.hiddenModels ?? NO_MODELS;
  const modelOrder = modelPreferences?.modelOrder ?? NO_MODELS;
  const favoriteModels = Arr.filterMap(favorites, (favorite) =>
    favorite.provider === instanceId ? Result.succeed(favorite.model) : Result.failVoid,
  );
  const resetLabel = driverOption?.label ?? String(driver);
  const projectOverride = showProjectOverride
    ? {
        value: projectOverrideValue,
        effectiveEnabled: projectOverrideEffectiveEnabled,
        onChange: (next: boolean) => actions.writeProjectOverride(instanceId, next),
        onReset: () => actions.writeProjectOverride(instanceId, undefined),
      }
    : undefined;
  const codexSetupMode = driver === "codex" ? readCodexSetupMode(instance.config) : null;
  const recommendedVersion = liveProvider?.compatibilityAdvisory?.recommendedVersion;
  const canInstallRecommended =
    !readOnly &&
    liveProvider !== undefined &&
    Boolean(liveProvider.compatibilityAdvisory?.message) &&
    Boolean(recommendedVersion) &&
    liveProvider.versionAdvisory?.canInstallVersion === true;
  const showsCodexSetup =
    mode === "editor" && driver !== "antigravity" && codexSetupMode === "managed";
  const showsInstaller = mode === "editor" && !readOnly && liveProvider?.setup?.canInstall;
  const showsAuthentication =
    mode === "editor" &&
    driver !== "antigravity" &&
    !showsCodexSetup &&
    !readOnly &&
    liveProvider !== undefined &&
    !liveProvider.setup?.canInstall &&
    (liveProvider.setup?.canAuthenticate === true ||
      (liveProvider.driver === "acpRegistry" && liveProvider.installed));

  return (
    <ProviderInstanceCard
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      setupShowsAccount={
        showsCodexSetup || showsAuthentication || showsInstaller || driver === "antigravity"
      }
      secretSources={secretSources}
      acpProjects={acpProjects}
      projectOverride={projectOverride}
      onAcceptUrlAuth={
        readOnly ? undefined : (action) => actions.acceptUrlAuthentication(instanceId, action)
      }
      instanceId={instanceId}
      instance={instance}
      driverOption={driverOption}
      liveProvider={liveProvider}
      mode={mode}
      selected={selected}
      onSelect={mode === "list" ? () => actions.selectInstance(instanceId) : undefined}
      readOnly={readOnly}
      runtime={
        mode === "editor" && codexSetupMode === "managed" ? (
          <CodexManagedRuntimeFields
            environmentId={environmentId}
            instanceId={instanceId}
            provider={liveProvider}
          />
        ) : undefined
      }
      canWriteSettings={canWriteSettings}
      setup={
        mode === "editor" && driver === "antigravity" ? (
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            binaryPath={configuredBinaryPath(instance.config)}
            authMethod={readAntigravityAuthMethod(instance.config)}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? "Antigravity"}
            managedRuntime
            showEnvironmentRow={false}
          />
        ) : showsCodexSetup ? (
          <CodexSetupSection
            environmentId={environmentId}
            instanceId={instanceId}
            provider={liveProvider}
            mode={codexSetupMode}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onModeChange={(setupMode) =>
              actions.enableInstance(instanceId, {
                ...instance,
                enabled: true,
                config: {
                  ...(instance.config !== null && typeof instance.config === "object"
                    ? instance.config
                    : {}),
                  enabled: true,
                  setupMode,
                },
              })
            }
          />
        ) : showsInstaller ? (
          // The server offers install only for the default command, so no binary path is custom here.
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? liveProvider.displayName ?? String(driver)}
            showEnvironmentRow={false}
          />
        ) : showsAuthentication ? (
          <ProviderAuthenticationSection
            key={`${environmentId}:${instanceId}`}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            readOnly={readOnly}
          />
        ) : mode === "editor" &&
          !readOnly &&
          driver === "cursor" &&
          liveProvider?.setup?.canAuthenticate === false ? (
          <SettingsRow
            title={gt`Grok Build account`}
            description={gt`Using CURSOR_API_KEY. Remove it from this provider's environment to use browser sign-in.`}
          />
        ) : mode === "editor" &&
          !readOnly &&
          liveProvider &&
          liveProvider.auth?.status !== "authenticated" ? (
          <ProviderExternalSetupRow
            driver={liveProvider.driver}
            providerName={liveProvider.displayName ?? driverOption?.label ?? String(driver)}
            environmentLabel={environmentLabel}
            installed={liveProvider.installed}
            documentationUrl={liveProvider.setup?.documentationUrl}
          />
        ) : null
      }
      onUpdate={(next) => actions.updateInstance(instanceId, instance, next)}
      onDelete={mode === "editor" ? () => actions.deleteInstance(instanceId, instance) : undefined}
      headerAction={
        mode === "editor" && isDefault && isDirty ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ provider: resetLabel }} provider settings to default`}
            onClick={() => actions.resetDefaultInstance(driver)}
          />
        ) : null
      }
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelOrder={modelOrder}
      onHiddenModelsChange={(next, affectedModels) => {
        const hidden = new Set(next);
        void actions.updateModelPreferences({
          setModelsHidden: affectedModels.map((model) => ({
            provider: instanceId,
            model,
            hidden: hidden.has(model),
          })),
        });
      }}
      onToggleFavorite={(model) => {
        void actions.toggleModelFavorite(instanceId, model);
      }}
      onFavoriteModelsChange={(next) => {
        void actions.updateModelPreferences({
          setModelFavorites: modelListChanges(favoriteModels, next).map(({ model, selected }) => ({
            provider: instanceId,
            model,
            favorite: selected,
          })),
        });
      }}
      onModelOrderChange={(nextOrder) => {
        void actions.updateModelPreferences({
          setProviderModelOrder: { provider: instanceId, modelOrder: nextOrder },
        });
      }}
      onInstallRecommended={
        canInstallRecommended
          ? () => {
              void actions.runProviderUpdate(liveProvider, recommendedVersion ?? undefined);
            }
          : undefined
      }
      receivingSource={actions.receivingSource}
      credentialSyncStatus={actions.credentialSyncStatusFor(instanceId)}
      onRemoveFromLinkedMachines={
        readOnly ? undefined : () => actions.removeFromLinkedMachines(instanceId)
      }
      onSyncToLinkedMachinesEnabled={
        readOnly ? undefined : () => actions.shareAccount(instanceId, driver)
      }
      onRunUpdate={
        !readOnly && updateCandidate
          ? () => {
              if (!isInstanceUpdateRunning) void actions.runProviderUpdate(updateCandidate);
            }
          : undefined
      }
      isUpdating={isInstanceUpdateRunning}
    />
  );
}
