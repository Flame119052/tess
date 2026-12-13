import * as Equal from "effect/Equal";
import { msg, useGT } from "gt-react";
import { m } from "~/i18n/messages";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  ProviderInstanceId,
  type ScopedProjectRef,
  type ServerProvider,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import { loadBalancingSendWarning } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import {
  machineCanRunSelections,
  providerCanRoute,
  routingChecksForSelections,
} from "./draftRoutingModel";
import { useDraftRoutingReadiness } from "./useDraftRoutingReadiness";
import {
  explicitDraftModelPin,
  modelSelectionForProviderDispatch,
  planAutomaticDraftModelTransfer,
} from "./draftModelTransfer";

export type DraftEnvironmentRefreshResult =
  | { readonly ready: false }
  | {
      readonly ready: true;
      readonly expectedComposerSelection: {
        readonly provider: ProviderDriverKind;
        readonly modelSelection: ModelSelection;
      } | null;
      /** Written by the send path only after its edit watch closes; null when already pinned. */
      readonly writeModelSelection: ModelSelection | null;
    };

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingSettings: {
    readonly loadBalancingWeights: Readonly<Record<string, number>>;
  };
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  /** What this draft would send: its multiple-model picks, else its one model; empty when unknown. */
  readonly modelSelections: ReadonlyArray<ModelSelection>;
  /** The single-model selection an automatic move must keep visible; null for multiple-model sends. */
  readonly carriedModelSelection: ModelSelection | null;
  readonly selectedProvider: ProviderDriverKind;
  readonly composerHasAttachments: boolean;
  readonly activeProjectKey: string | null;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly sendInFlightRef: { readonly current: boolean };
}

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
export function carryFanoutSelections(
  draft: Pick<DraftSessionState, "environmentId" | "threadId">,
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  const selectionsOn = (id: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, draft.threadId)));
  appAtomRegistry.set(
    selectionsOn(environmentId),
    appAtomRegistry.get(selectionsOn(draft.environmentId)),
  );
}

// A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
function readDestinationWorkspace(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return retargetDraftWorkspace(draft, projectRef, AbortSignal.timeout(5_000));
}

// The base a new worktree starts from follows the draft to another machine when it exists there.
function worktreeBase(draft: DraftSessionState) {
  return draft.envMode === "worktree" && draft.worktreePath === null ? draft.branch : null;
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

function planModelTransfer(
  draftId: DraftId,
  draft: DraftSessionState,
  projectRef: ScopedProjectRef,
  selection: ModelSelection | null,
  normalizeExplicitPin: (pin: ModelSelection) => ModelSelection | null,
) {
  return planAutomaticDraftModelTransfer({
    draft: useComposerDraftStore.getState().getComposerDraft(draftId),
    moved: changesProject(draft, projectRef),
    selection,
    normalizeExplicitPin,
  });
}

function expectedComposerSelection(
  provider: ProviderDriverKind,
  transfer: ReturnType<typeof planModelTransfer>,
) {
  return transfer.type === "write" || transfer.type === "keep"
    ? { provider, modelSelection: transfer.selection }
    : null;
}

function transferSurvivesDestination(
  providers: ReadonlyArray<ServerProvider> | undefined,
  provider: ProviderDriverKind,
  transfer: ReturnType<typeof planModelTransfer>,
  explicitPin: ModelSelection | undefined,
) {
  if (transfer.type !== "write" && transfer.type !== "keep") return true;
  const selection = transfer.type === "keep" ? explicitPin : transfer.selection;
  const destination = providers?.find(
    (candidate) =>
      candidate.instanceId === transfer.selection.instanceId && candidate.driver === provider,
  );
  return (
    selection !== undefined &&
    destination !== undefined &&
    Equal.equals(
      modelSelectionForProviderDispatch({
        provider,
        models: destination.models,
        selection,
      }),
      transfer.selection,
    )
  );
}

/**
 * Which machine an unsent draft runs on: automatic load balancing across the
 * project's machines, or a manual switch, which may first open a scratch
 * project on the target machine.
 */
export function useDraftEnvironmentRouting(input: DraftEnvironmentRoutingInput) {
  const gt = useGT();
  const {
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    modelSelections,
    carriedModelSelection,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  } = input;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const needsLoadBalancing = automaticEnvironment && !draftThread?.loadBalancedEnvironmentId;
  const routableEnvironments = automaticEnvironment
    ? logicalProjectEnvironments.filter((candidate) => {
        const environment = environmentById.get(candidate.environmentId);
        return (
          environment?.connection.phase === "connected" &&
          (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
          referencedThreadContexts.every(
            (record) => record.environmentId === candidate.environmentId,
          )
        );
      })
    : [];
  const routingCwd = (target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
  }) => {
    if (
      draftThread?.environmentId === target.environmentId &&
      draftThread.projectId === target.projectId &&
      draftThread.worktreePath
    )
      return draftThread.worktreePath;
    return allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    )?.workspaceRoot;
  };
  const scans = routableEnvironments.flatMap((target) => {
    if (!target.projectId || modelSelections.length === 0) return [];
    const providers = providersByEnvironment.get(target.environmentId) ?? [];
    const settings = environmentById.get(target.environmentId)?.serverConfig?.settings;
    return routingChecksForSelections(providers, modelSelections, routingCwd(target)).flatMap(
      ({ instanceId, cwd }) => {
        if (!cwd) return [];
        const account = providers.find((entry) => entry.instanceId === instanceId);
        return account && providerCanRoute(account, settings, target.projectId)
          ? [{ environmentId: target.environmentId, instanceId, cwd }]
          : [];
      },
    );
  });
  const { scanning, refreshAccounts } = useDraftRoutingReadiness(scans);
  const providersForAutomaticTarget = (target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => {
    const providers = providersByEnvironment.get(target.environmentId) ?? [];
    const cwd = routingCwd(target);
    return cwd ? resolveProvidersForCwd(providers, cwd) : providers;
  };
  const explicitPinOnDraftProvider = (draft: DraftSessionState, pin: ModelSelection) => {
    const source = providersForAutomaticTarget({
      environmentId: draft.environmentId,
      projectId: draft.projectId,
    }).find((candidate) => candidate.instanceId === pin.instanceId);
    return source
      ? modelSelectionForProviderDispatch({
          provider: source.driver,
          models: source.models,
          selection: pin,
        })
      : null;
  };
  const activeExplicitPin = () =>
    explicitDraftModelPin(
      draftId ? useComposerDraftStore.getState().getComposerDraft(draftId) : undefined,
    );
  const transferableSelection = (
    id: DraftId,
    draft: DraftSessionState,
    projectRef: ScopedProjectRef,
  ) => {
    const transfer = planModelTransfer(id, draft, projectRef, carriedModelSelection, (pin) =>
      explicitPinOnDraftProvider(draft, pin),
    );
    if (transfer.type === "refuse") return null;
    return transferSurvivesDestination(
      providersForAutomaticTarget(projectRef),
      selectedProvider,
      transfer,
      activeExplicitPin(),
    )
      ? transfer
      : null;
  };
  const capableEnvironments = routableEnvironments.filter((candidate) => {
    if (!candidate.projectId) return false;
    const providers = providersByEnvironment.get(candidate.environmentId) ?? [];
    const settings = environmentById.get(candidate.environmentId)?.serverConfig?.settings;
    if (modelSelections.length === 0) {
      return providers.some(
        (provider) =>
          (activeProviderInstanceId === null || provider.instanceId === activeProviderInstanceId) &&
          provider.driver === selectedProvider &&
          providerCanRoute(provider, settings, candidate.projectId),
      );
    }
    if (
      draftId &&
      draftThread &&
      carriedModelSelection &&
      !transferableSelection(
        draftId,
        draftThread,
        scopeProjectRef(candidate.environmentId, candidate.projectId),
      )
    )
      return false;
    return machineCanRunSelections(
      providers,
      modelSelections,
      settings,
      candidate.projectId,
      draftThread ? providersByEnvironment.get(draftThread.environmentId) : undefined,
      routingCwd(candidate),
    );
  });
  const waitingForCatalog = scanning && capableEnvironments.length === 0;
  const noModelMatch =
    !waitingForCatalog &&
    modelSelections.length > 0 &&
    routableEnvironments.length > 0 &&
    capableEnvironments.length === 0;
  const loadBalancingCandidates = capableEnvironments
    .toSorted((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    })
    .map((candidate) => candidate.environmentId);
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing ? loadBalancingCandidates : [],
    loadBalancingSettings.loadBalancingWeights,
  );
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({ input, loadBalancingCandidates }));
  const readWorktreeBase = async (projectRef: ScopedProjectRef, branch: string | null) => {
    const cwd = readProject(projectRef)?.workspaceRoot;
    if (!cwd) return null;
    const { environmentId } = projectRef;
    const call = { signal: AbortSignal.timeout(5_000) };
    if (branch) {
      let cursor: number | undefined;
      do {
        const matching = await readRefs(
          {
            environmentId,
            input: {
              cwd,
              query: branch.slice(0, 256),
              cursor,
              includeMatchingRemoteRefs: true,
              // Only a refresh confirms a base created outside T3 Code since the last listing.
              refresh: cursor === undefined,
            },
          },
          call,
        );
        if (matching._tag !== "Success") break;
        if (matching.value.refs.some((ref) => ref.name === branch)) return branch;
        cursor = matching.value.nextCursor ?? undefined;
      } while (cursor !== undefined && !call.signal.aborted);
    }
    const result = await readRefs({ environmentId, input: { cwd, limit: 2 } }, call);
    return result._tag === "Success" ? resolveDefaultWorktreeBaseBranch(result.value.refs) : null;
  };
  const readWorktreeBaseStable = useStableCallback(readWorktreeBase);
  const refreshBeforeSend = (): Promise<DraftEnvironmentRefreshResult> | null => {
    if (
      !automaticEnvironment ||
      !draftId ||
      !draftThread?.loadBalancedEnvironmentId ||
      draftThread.promotedTo ||
      composerHasAttachments
    )
      return null;
    const originalDraft = getDraftSession(draftId);
    const scope = mountedRoutingScope.current;
    if (!originalDraft || !scope) return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const readCurrentRouting = () => {
      const current = readRouting();
      const latestDraft = getDraftSession(draftId);
      const draftMatches =
        latestDraft === originalDraft ||
        // The picker may fill an empty base while any of the routing reads are pending.
        // Its automatic write keeps the routing mode; a manual pick switches it to manual.
        (originalDraft.envMode === "worktree" &&
          originalDraft.branch === null &&
          latestDraft?.branch != null &&
          shallow(latestDraft, {
            ...originalDraft,
            branch: latestDraft.branch,
            environmentSelection: originalDraft.environmentSelection ?? "auto",
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.automaticEnvironment &&
        !current.input.composerHasAttachments &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        Equal.equals(current.input.carriedModelSelection, carriedModelSelection) &&
        Equal.equals(current.input.modelSelections, modelSelections) &&
        current.input.loadBalancingSettings.loadBalancingWeights ===
          loadBalancingSettings.loadBalancingWeights &&
        current.loadBalancingCandidates.join("\n") === loadBalancingCandidates.join("\n") &&
        draftMatches &&
        useComposerDraftStore.getState().getComposerDraft(draftId) === composerDraft
        ? current
        : null;
    };
    return loadBalancing.refreshSelection(loadBalancingCandidates).then(async (environmentId) => {
      const current = readCurrentRouting();
      if (!current) return { ready: false };
      const target = current.input.logicalProjectEnvironments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      const unavailable = (modelUnavailable: boolean, verificationFailed = false) => {
        toastManager.add({
          type: "warning",
          ...loadBalancingSendWarning({
            pending: waitingForCatalog,
            threadContexts: referencedThreadContexts,
            candidateEnvironmentIds: logicalProjectEnvironments.map(
              (candidate) => candidate.environmentId,
            ),
            noModelMatch: modelUnavailable,
            verificationFailed,
          }),
        });
        return { ready: false as const };
      };
      if (!target?.projectId || !loadBalancingCandidates.includes(target.environmentId)) {
        return unavailable(noModelMatch);
      }
      const projectRef = scopeProjectRef(target.environmentId, target.projectId);
      const transfer = transferableSelection(draftId, originalDraft, projectRef);
      if (!transfer) return unavailable(true);
      const moved = changesProject(originalDraft, projectRef);
      const workspace = moved ? await readDestinationWorkspace(originalDraft, projectRef) : {};
      const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
      const branch =
        isWorktree && (moved || originalDraft.branch === null)
          ? await readWorktreeBase(projectRef, originalDraft.branch)
          : moved
            ? null
            : originalDraft.branch;
      if (modelSelections.length > 0) {
        if (!readCurrentRouting()) return { ready: false };
        const cwd = routingCwd(target);
        const providers = providersByEnvironment.get(target.environmentId) ?? [];
        const fresh = await refreshAccounts(target.environmentId, providers, modelSelections, cwd);
        if (!readCurrentRouting()) return { ready: false };
        if (fresh.length === 0) return unavailable(false, true);
        const settings = environmentById.get(target.environmentId)?.serverConfig?.settings;
        if (
          !machineCanRunSelections(
            fresh,
            modelSelections,
            settings,
            target.projectId,
            providers,
            cwd,
          ) ||
          !transferSurvivesDestination(
            resolveProvidersForCwd(fresh, cwd),
            selectedProvider,
            transfer,
            activeExplicitPin(),
          )
        ) {
          return unavailable(true);
        }
      }
      if (
        !readCurrentRouting()?.input.logicalProjectEnvironments.some(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.projectId === target.projectId,
        )
      )
        return { ready: false };

      carryFanoutSelections(originalDraft, target.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: target.environmentId,
          ...workspace,
          branch,
        }),
      );
      return {
        ready: true,
        expectedComposerSelection: expectedComposerSelection(selectedProvider, transfer),
        writeModelSelection: transfer.type === "write" ? transfer.selection : null,
      };
    });
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const isEnvironmentChanging = busyEnvironmentChange?.scope === environmentChangeScope;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the resolved load-balanced environment into the draft store once the async pick settles
  useEffect(() => {
    if (
      !needsLoadBalancing ||
      loadBalancing.pending ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId || !loadBalancingCandidates.includes(target.environmentId)) return;
    const draft = getDraftSession(draftId);
    if (!draft) return;
    const projectRef = scopeProjectRef(target.environmentId, target.projectId);
    const transfer = transferableSelection(draftId, draft, projectRef);
    if (!transfer) return;
    const base = worktreeBase(draft);
    carryFanoutSelections(draft, target.environmentId);
    if (transfer.type === "write") {
      useComposerDraftStore
        .getState()
        .setModelSelection(draftId, transfer.selection, { replaceOptions: true });
    }
    setDraftThreadContext(draftId, {
      projectRef,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: target.environmentId,
      ...(base === null ? {} : { branch: base }),
    });
    if (changesProject(draft, projectRef)) {
      const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
      const workspace = readDestinationWorkspace(draft, projectRef);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        current,
        workspace.then((resolved) => ({ ...current, ...resolved })),
      );
      if (base !== null) {
        // The base stays only while the destination keeps the draft a worktree and has the branch.
        void Promise.all([workspace, readWorktreeBaseStable(projectRef, base)]).then(
          ([resolvedWorkspace, resolvedBase]) => {
            const latest = getDraftSession(draftId);
            if (
              latest?.environmentId !== projectRef.environmentId ||
              latest.projectId !== projectRef.projectId ||
              latest.environmentSelection !== "auto" ||
              latest.worktreePath !== null ||
              latest.branch !== base
            )
              return;
            const branch =
              (resolvedWorkspace.envMode ?? draft.envMode) !== "worktree"
                ? null
                : (resolvedBase ?? base);
            if (branch !== base)
              setDraftThreadContext(draftId, { environmentSelection: "auto", branch });
          },
        );
      }
    }
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    loadBalancingCandidates,
    transferableSelection,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    sendInFlightRef,
    getDraftSession,
    setDraftThreadContext,
    readWorktreeBaseStable,
  ]);
  // A change in flight belongs to the draft and project it started on.
  const environmentChangeRef = useRef<{
    readonly controller: AbortController;
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const environmentChangeScopeRef = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the current change scope into a ref that async environment switches compare against
  useLayoutEffect(() => {
    environmentChangeScopeRef.current = environmentChangeScope;
  });
  // Leaving the scope, or unmounting, abandons a change still in flight.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons an in-flight environment change when the draft or project scope changes or unmounts
  useLayoutEffect(
    () => () => {
      if (environmentChangeRef.current?.scope === environmentChangeScope) {
        environmentChangeRef.current.controller.abort();
        environmentChangeRef.current = null;
      }
    },
    [environmentChangeScope],
  );
  const readPendingEnvironmentChange = () => {
    const pending = environmentChangeRef.current;
    return pending !== null && pending.scope === environmentChangeScopeRef.current ? pending : null;
  };
  const onAutoEnvironment = () => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    if (composerHasAttachments) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: m(msg("Keep attachments on this machine")),
        description: m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      });
      return;
    }
    environmentChangeRef.current?.controller.abort();
    environmentChangeRef.current = null;
    setBusyEnvironmentChange(null);
    loadBalancing.refresh(
      logicalProjectEnvironments.map((environment) => environment.environmentId),
    );
    const draft = getDraftSession(draftId);
    setDraftThreadContext(draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
      branch: draft ? worktreeBase(draft) : null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? draftThread?.loadBalancedEnvironmentId
      ? gt`Auto balance`
      : loadBalancing.pending || waitingForCatalog
        ? gt`Checking machines…`
        : loadBalancing.failed
          ? gt`Auto balance unavailable`
          : gt`Auto balance`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(null);
    const readSwitchingDraft = () => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId
      )
        return null;
      return currentDraft;
    };
    const retarget = async (project: (typeof allProjects)[number]): Promise<void> => {
      const draft = readSwitchingDraft();
      if (!draft) return;
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      // Use the catalog-backed list: an unpaired machine can still have a cached project snapshot.
      const findDestination = (projects: typeof allProjects) =>
        projects.find(
          (candidate) =>
            candidate.environmentId === projectRef.environmentId &&
            candidate.id === projectRef.projectId,
        );
      const workspaceRoot = findDestination(readProjects())?.workspaceRoot;
      const controller = new AbortController();
      const unsubscribe = subscribeProjects((projects) => {
        if (findDestination(projects)?.workspaceRoot !== workspaceRoot) controller.abort();
      });
      const workspaceRead =
        workspaceRoot === undefined
          ? Promise.resolve({})
          : retargetDraftWorkspace(
              draft,
              projectRef,
              AbortSignal.any([request.controller.signal, controller.signal]),
            );
      const base = worktreeBase(draft);
      const [defaultWorkspace, resolvedBase] = await Promise.all([
        workspaceRead.finally(unsubscribe),
        base === null ? null : readWorktreeBase(projectRef, base),
      ]);
      const currentDraft = readSwitchingDraft();
      if (!currentDraft) return;
      const destination = findDestination(readProjects());
      if (!destination) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: m(msg("This project is no longer available.")),
          }),
        );
        return;
      }
      if (controller.signal.aborted || destination.workspaceRoot !== workspaceRoot) {
        return retarget(destination);
      }
      const workspace: Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">> =
        currentDraft.workspaceExplicit || currentDraft.worktreePath !== null
          ? {}
          : defaultWorkspace;
      const moved = changesProject(currentDraft, projectRef);
      const keptBase =
        moved &&
        resolvedBase !== null &&
        (workspace.envMode ?? currentDraft.envMode) === "worktree" &&
        worktreeBase(currentDraft) === base
          ? { branch: resolvedBase }
          : {};
      carryFanoutSelections(currentDraft, target.environmentId);
      if (activeProjectIsScratch) {
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
            ...workspace,
            ...keptBase,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          ...workspace,
          ...keptBase,
        });
      }
      if (moved) seedDraftModelSelection(draftId, projectRef);
    };
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const knownProject = allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    );
    if (target.projectId !== null && !knownProject) {
      finish();
      return;
    }
    const switchMachine = async () => {
      const project =
        knownProject ??
        (await openScratchProject(target.environmentId, m(msg("Could not switch machine"))));
      if (project) await retarget(project);
    };
    setBusyEnvironmentChange(request);
    void switchMachine().finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  return {
    needsLoadBalancing,
    loadBalancing: {
      ...loadBalancing,
      pending: loadBalancing.pending || waitingForCatalog,
      noModelMatch,
    },
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}
