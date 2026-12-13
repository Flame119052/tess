import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import type { VcsListRefsInput, VcsRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ProjectReadFileResult, ServerProvider } from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import { flushSync } from "react-dom";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { toastManager } from "../ui/toast";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { useComposerProviderModel } from "./useComposerProviderModel";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  scans: [] as readonly {
    environmentId: EnvironmentId;
    instanceId: ProviderInstanceId;
    cwd: string;
  }[],
  scanning: false,
  refreshAccounts:
    vi.fn<
      (
        environmentId: EnvironmentId,
        providers: readonly ServerProvider[],
        selections: readonly import("@t3tools/contracts").ModelSelection[],
        cwd: string | undefined,
      ) => Promise<readonly ServerProvider[]>
    >(),
  refs: [] as VcsRef[],
  refsEnvironment: "machine-b",
  beforeRefs: vi.fn<() => Promise<void>>(),
  projectListeners: new Set<(projects: readonly EnvironmentProject[]) => void>(),
  getProjectFileQueryAtom:
    vi.fn<
      (
        environmentId: EnvironmentId,
        root: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, never>>
    >(),
  pickedEnvironmentId: null as EnvironmentId | null,
  refreshSelection: vi.fn<(ids: readonly EnvironmentId[]) => Promise<EnvironmentId | null>>(),
  candidates: [] as readonly EnvironmentId[],
}));
vi.mock("./useDraftRoutingReadiness", () => ({
  useDraftRoutingReadiness: (scans: typeof resources.scans) => {
    resources.scans = scans;
    return { scanning: resources.scanning, refreshAccounts: resources.refreshAccounts };
  },
}));
vi.mock("../../hooks/useLoadBalancedEnvironment", () => ({
  useLoadBalancedEnvironment: (candidates: readonly EnvironmentId[]) => ({
    candidates: (resources.candidates = candidates),
    pending: false,
    failed: false,
    environmentId: resources.pickedEnvironmentId,
    refresh: () => {},
    refreshSelection: resources.refreshSelection,
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => resources.projects,
  readProjects: () => resources.projects,
  subscribeProjects: (listener: (projects: readonly EnvironmentProject[]) => void) => {
    resources.projectListeners.add(listener);
    return () => resources.projectListeners.delete(listener);
  },
  readThreadShells: () => [],
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    resources.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
}));
vi.mock("../../hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));

vi.mock(import("../../state/vcs"), async (original) => {
  const { vcsEnvironment } = await original();
  const Effect = await import("effect/Effect");
  return {
    vcsEnvironment: {
      ...vcsEnvironment,
      readRefs: {
        ...vcsEnvironment.readRefs,
        run: (
          _registry,
          {
            environmentId,
            input,
          }: {
            environmentId: EnvironmentId;
            input: VcsListRefsInput;
          },
        ) =>
          Effect.promise(async () => {
            await resources.beforeRefs();
            const refs =
              environmentId === resources.refsEnvironment
                ? resources.refs.filter((ref) => {
                    if (
                      !input.includeMatchingRemoteRefs &&
                      ref.isRemote &&
                      resources.refs.some(
                        (local) => !local.isRemote && ref.name === `origin/${local.name}`,
                      )
                    )
                      return false;
                    return !input.query || ref.name.includes(input.query);
                  })
                : [];
            return {
              refs,
              isRepo: true,
              hasPrimaryRemote: false,
              nextCursor: null,
              totalCount: refs.length,
            };
          }),
      },
    },
  };
});
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: resources.getProjectFileQueryAtom,
}));

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "t3.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function projectFileAtom(contents: string) {
  return Atom.make(projectFileResult(contents));
}

function holdProjectFile() {
  const pending = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  resources.getProjectFileQueryAtom.mockReturnValue(pending);
  return (contents: string) => appAtomRegistry.set(pending, projectFileResult(contents));
}

function setup() {
  resources.scans = [];
  resources.scanning = false;
  resources.refreshAccounts.mockReset().mockImplementation(async (_id, accounts) => accounts);
  resources.refreshSelection.mockReset();
  resources.getProjectFileQueryAtom.mockReset().mockReturnValue(projectFileAtom("{}"));
  resources.refs = [];
  resources.refsEnvironment = "machine-b";
  resources.beforeRefs.mockReset().mockResolvedValue(undefined);
  resources.projects = [];
  resources.projectListeners.clear();
  resources.pickedEnvironmentId = null;
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-11-10T01:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    draftThread: store.getDraftSession(draftId),
    envLocked: false,
    automaticEnvironment: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: new Map(
      [a, b].map((id): [EnvironmentId, EnvironmentPresentation] => [
        id,
        {
          environmentId: id,
          label: id,
          displayUrl: null,
          pinned: false,
          entry: {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: id,
              httpBaseUrl: "http://localhost:3000",
              wsBaseUrl: "ws://localhost:3000",
            }),
            profile: Option.none(),
            enabled: true,
          },
          connection: { phase: "connected", error: null, traceId: null },
          refusedRouteIds: [],
          serverConfig: null,
        },
      ]),
    ),
    providersByEnvironment: new Map([a, b].map((id) => [id, [provider]])),
    loadBalancingSettings: { loadBalancingWeights: {} },
    modelSelections: [],
    carriedModelSelection: null,
    referencedThreadContexts: [],
    activeProviderInstanceId: provider.instanceId,
    selectedProvider: provider.driver,
    composerHasAttachments: false,
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  resources.refreshSelection.mockImplementation(async (ids) => (ids.includes(b) ? b : null));
  return { a, b, draftId, input, store };
}

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
  onPrepared?: (ready: boolean | null) => void;
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function useProbeComposerResolution(input: HarnessProps["input"]) {
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const providerStatuses = input.providersByEnvironment.get(draft!.environmentId) ?? [];
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: Object.fromEntries(
      providerStatuses.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, config: { customModels: [] } },
      ]),
    ),
  };
  return useComposerProviderModel({
    providerStatuses,
    settings,
    activeProjectId: draft!.projectId,
    threadRef: input.draftId!,
    threadModelSelection: null,
    projectModelSelection: null,
    promptInjectionState: "none",
    threadStarted: false,
    candidateInstanceIds: [],
    lockedProvider: null,
    lockedInstanceId: null,
  });
}

function ComposerResolutionProbe({ input }: Pick<HarnessProps, "input">) {
  const resolution = useProbeComposerResolution(input);
  const options = resolution.composerProviderState.modelOptionsForDispatch;
  return (
    <output data-testid="composer-resolution">
      {resolution.selectedInstanceId}:{resolution.selectedModel}:
      {options?.map((option) => `${option.id}=${String(option.value)}`).join(",")}
    </output>
  );
}

function ComposerResolvedHarness(props: HarnessProps) {
  const resolution = useProbeComposerResolution(props.input);
  const carriedModelSelection = resolution.selectedProviderEntry
    ? createModelSelection(
        resolution.selectedInstanceId,
        resolution.selectedModel,
        resolution.composerProviderState.modelOptionsForDispatch,
      )
    : null;
  const input = {
    ...props.input,
    modelSelections: carriedModelSelection === null ? [] : [carriedModelSelection],
    carriedModelSelection,
  };
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} input={input} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input, onPrepared }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = useAtomValue(
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(draft!.environmentId, draft!.threadId)),
    ),
  );
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <ComposerResolutionProbe input={input} />
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button
        disabled={routing.isEnvironmentChanging}
        onClick={async () => {
          const ready = await routing.refreshBeforeSend();
          if (ready !== null && ready.ready) {
            const writeModelSelection = ready.writeModelSelection;
            const targetDraftId = input.draftId;
            if (writeModelSelection !== null && targetDraftId !== null) {
              flushSync(() =>
                useComposerDraftStore
                  .getState()
                  .setModelSelection(targetDraftId, writeModelSelection, {
                    replaceOptions: true,
                  }),
              );
            }
          }
          onPrepared?.(ready === null ? null : ready.ready);
        }}
      >
        Send
      </button>
    </>
  );
}

it("refreshes a stored automatic choice before sending an unsent draft", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  const selections = ["model-a", "model-b"].map((model) =>
    createModelSelection(ProviderInstanceId.make("codex"), model),
  );
  const threadId = input.draftThread!.threadId;
  const destinationSelections = draftFanoutSelectionsAtom(
    scopedThreadKey(scopeThreadRef(b, threadId)),
  );
  appAtomRegistry.set(destinationSelections, null);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(a, threadId))),
    selections,
  );
  store.setDraftThreadContext(draftId, {
    branch: "main",
    envMode: "worktree",
    workspaceExplicit: true,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)).toMatchObject({
    loadBalancedEnvironmentId: b,
    branch: "main",
    envMode: "worktree",
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  expect(appAtomRegistry.get(destinationSelections)).toEqual(selections);
});

it.each(["manual", "attachments", "promoted"] as const)(
  "keeps the machine for %s drafts",
  async (kind) => {
    const { a, draftId, input, store } = setup();
    if (kind === "manual") store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
    const guardedInput = {
      ...input,
      automaticEnvironment: kind !== "manual",
      composerHasAttachments: kind === "attachments",
      draftThread:
        kind === "promoted"
          ? {
              ...input.draftThread!,
              promotedTo: { environmentId: a, threadId: input.draftThread!.threadId },
            }
          : input.draftThread,
    };
    await using screen = await render(<Harness input={guardedInput} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

function setUpProjects({ a, b, input }: ReturnType<typeof setup>) {
  resources.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: input.draftThread!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
}

function fanoutSetup() {
  const routing = setup();
  setUpProjects(routing);
  const { a, b, draftId, input, store } = routing;
  const threadId = input.draftThread!.threadId;
  const selectionsOn = (environmentId: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  appAtomRegistry.set(selectionsOn(b), null);
  appAtomRegistry.set(selectionsOn(a), models("gpt-6.1-sol", "gpt-6.1-luna"));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, selectionsOn, models };
}

it.each([
  { branch: "source-only", expected: "remote-base" },
  { branch: "shared", expected: "shared" },
])("sends on a usable destination worktree base from $branch", async ({ branch, expected }) => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    branch,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  resources.refs = [
    { name: "remote-base", current: true, isDefault: true, worktreePath: null },
    { name: "shared", current: false, isDefault: false, worktreePath: null },
    { name: "release", current: false, isDefault: false, worktreePath: null },
    {
      name: "origin/release",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  const resolveFile = holdProjectFile();
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{ ...input, draftThread: store.getDraftSession(draftId) }}
      onPrepared={onPrepared}
    />,
  );

  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.getProjectFileQueryAtom).toHaveBeenCalled());
  expect(onPrepared).not.toHaveBeenCalled();
  await act(async () => resolveFile('{"defaultThreadEnvMode":"worktree"}'));
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    envMode: "worktree",
    branch: expected,
  });
});

it("keeps the selected models when the draft switches machine by hand", async () => {
  const { a, b, draftId, input, store, selectionsOn, models } = fanoutSetup();
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () => appAtomRegistry.set(selectionsOn(b), models("gpt-6.1-sol")));
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  const { b, draftId, input, store } = fanoutSetup();
  const codex = ProviderInstanceId.make("codex");
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it("takes the destination's default workspace when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // The source's own default, never picked by the user.
  store.setDraftThreadContext(draftId, { envMode: "local", startFromOrigin: false });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
});

it("keeps a workspace the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // Picked by hand, even though it is also the source's default.
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    workspaceExplicit: true,
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("local");
});

it("keeps a remote base the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // New worktree picked by hand, so the destination's default workspace does not apply.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("takes the destination's default base when the picked one is missing there", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("main");
});

it("keeps a remote base the user picked when the draft switches to Auto balance", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "origin/release/next" });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await screen.getByRole("button", { name: "Auto balance" }).click();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("keeps a remote base the user picked when Auto balance moves the draft to another machine", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) => ({
    ...project,
    defaultThreadEnvMode: "worktree" as const,
  }));
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // Worktree mode is the project's default; only the base was picked by hand.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    branch: "origin/release/next",
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  resources.pickedEnvironmentId = b;
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: b, envMode: "worktree", branch: "origin/release/next" });
  // The destination's refs and default workspace settle after the move.
  await vi.waitFor(() => expect(resources.beforeRefs).toHaveBeenCalled());
  await act(async () => {});
  expect(store.getDraftSession(draftId)).toMatchObject({
    envMode: "worktree",
    branch: "origin/release/next",
  });
});

const codex = ProviderInstanceId.make("codex");

function catalog(
  ...slugs: Array<
    | string
    | {
        slug: string;
        aliases?: string[];
        capabilities?: ServerProvider["models"][number]["capabilities"];
      }
  >
): ServerProvider["models"] {
  return slugs.map((entry) => {
    const { slug, aliases, capabilities } =
      typeof entry === "string" ? { slug: entry, aliases: [], capabilities: null } : entry;
    return {
      slug,
      name: slug,
      aliases: aliases ?? [],
      isCustom: false,
      capabilities: capabilities ?? null,
    };
  });
}

function withCatalogs(
  routing: ReturnType<typeof setup>,
  models: {
    a: ReturnType<typeof catalog>;
    b: ReturnType<typeof catalog>;
    usageLimits?: ServerProvider["usageLimits"];
  },
) {
  const { a, b, input } = routing;
  const provider = input.providersByEnvironment.get(a)![0]!;
  return {
    ...input,
    providersByEnvironment: new Map([
      [a, [{ ...provider, models: models.a }]],
      [
        b,
        [
          {
            ...provider,
            models: models.b,
            ...(models.usageLimits && { usageLimits: models.usageLimits }),
          },
        ],
      ],
    ]),
  };
}

it.each([
  { name: "does not list the model", b: catalog("gpt-5.4-mini") },
  { name: "has no model catalog yet", b: catalog() },
])(
  "sends only to machines that can run the chosen model when the other $name",
  async ({ b: catalogB }) => {
    const routing = setup();
    const { a, draftId, store } = routing;
    const input = {
      ...withCatalogs(routing, { a: catalog("gpt-5.4"), b: catalogB }),
      modelSelections: [createModelSelection(codex, "gpt-5.4")],
    };
    await using screen = await render(<Harness input={input} />);
    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(resources.refreshSelection).toHaveBeenCalled());
    expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

it("skips a machine whose quota for the chosen model is used up", async () => {
  const routing = setup();
  const { a } = routing;
  const input = {
    ...withCatalogs(routing, {
      a: catalog("gpt-5.4"),
      b: catalog("gpt-5.4"),
      usageLimits: {
        checkedAt: "2026-12-13T00:00:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5 hour", usedPercent: 100 }],
      },
    }),
    modelSelections: [createModelSelection(codex, "gpt-5.4")],
  };
  await using screen = await render(<Harness input={input} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.refreshSelection).toHaveBeenCalled());
  expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
});

it("still moves to a machine that lists the chosen model under an alias", async () => {
  const routing = setup();
  const { a, b, draftId, store } = routing;
  const input = {
    ...withCatalogs(routing, {
      a: catalog("gpt-5.4"),
      b: catalog({ slug: "gpt-5.4-2026", aliases: ["gpt-5.4"] }),
    }),
    modelSelections: [createModelSelection(codex, "gpt-5.4")],
  };
  await using screen = await render(<Harness input={input} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
});

it("needs every model of a multiple-model send on the destination", async () => {
  const routing = setup();
  const { a } = routing;
  const input = {
    ...withCatalogs(routing, { a: catalog("model-a", "model-b"), b: catalog("model-a") }),
    modelSelections: ["model-a", "model-b"].map((model) => createModelSelection(codex, model)),
  };
  await using screen = await render(<Harness input={input} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.refreshSelection).toHaveBeenCalled());
  expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
});

it("does not pick a machine for the first time unless it can run the chosen model", async () => {
  const routing = setup();
  const { a, draftId, store } = routing;
  store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
  const input = {
    ...withCatalogs(routing, { a: catalog("gpt-5.4"), b: catalog("gpt-5.4-mini") }),
    draftThread: store.getDraftSession(draftId),
    modelSelections: [createModelSelection(codex, "gpt-5.4")],
  };
  await using _screen = await render(<Harness input={input} />);
  await vi.waitFor(() => expect(resources.candidates).toEqual([a]));
});

function providerAccount(
  base: ServerProvider,
  instanceId: string,
  models: ReturnType<typeof catalog>,
  extra: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    ...base,
    instanceId: ProviderInstanceId.make(instanceId),
    models,
    ...extra,
  };
}

function effortCapabilities(value: string): ServerProvider["models"][number]["capabilities"] {
  return {
    optionDescriptors: [
      {
        type: "select",
        id: "reasoningEffort",
        label: "Reasoning",
        currentValue: value,
        options: [{ id: value, label: value, isDefault: true }],
      },
    ],
  };
}

function effortAndFastCapabilities(
  value: string,
): ServerProvider["models"][number]["capabilities"] {
  return {
    optionDescriptors: [
      ...effortCapabilities(value)!.optionDescriptors!,
      { type: "boolean", id: "fastMode", label: "Fast mode" },
    ],
  };
}

function staleStickySetup(
  seedShown = true,
  modelYCapabilities: typeof effortCapabilities = effortCapabilities,
) {
  const routing = setup();
  const { a, b, draftId, input, store } = routing;
  const base = input.providersByEnvironment.get(a)![0]!;
  const codex = ProviderInstanceId.make("codex");
  const codexWork = ProviderInstanceId.make("codex-work");
  const stale = createModelSelection(codexWork, "model-x", [
    { id: "reasoningEffort", value: "xhigh" },
  ]);
  const shown = createModelSelection(codex, "model-y", [{ id: "reasoningEffort", value: "high" }]);
  store.setStickyModelSelection(stale);
  if (seedShown) store.setModelSelection(draftId, shown);
  store.setModelSelection(draftId, stale);
  const exhausted = {
    checkedAt: "2026-12-13T00:00:00.000Z",
    windows: [{ id: "primary", kind: "session" as const, label: "5 hour", usedPercent: 100 }],
  };
  const providersByEnvironment = new Map([
    [
      a,
      [
        providerAccount(
          base,
          "codex",
          catalog({ slug: "model-y", capabilities: modelYCapabilities("high") }),
        ),
      ],
    ],
    [
      b,
      [
        providerAccount(
          base,
          "codex",
          catalog({ slug: "model-y", capabilities: modelYCapabilities("high") }),
        ),
        providerAccount(
          base,
          "codex-work",
          catalog({ slug: "model-x", capabilities: effortCapabilities("xhigh") }),
          {
            usageLimits: exhausted,
          },
        ),
      ],
    ],
  ]);
  return {
    ...routing,
    input: {
      ...input,
      providersByEnvironment,
    },
    shown,
    stale,
  };
}

it.each(["first automatic placement", "refresh before send"] as const)(
  "keeps the shown fallback account, model and options after %s",
  async (path) => {
    const { a, b, draftId, input, shown, stale, store } = staleStickySetup();
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      input.draftThread = store.getDraftSession(draftId);
    }
    await using screen = await render(<ComposerResolvedHarness input={input} />);
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high");
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
    }
    await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high");
    expect(store.getComposerDraft(draftId)?.activeProvider).toBe(codex);
    expect(store.getComposerDraft(draftId)?.modelSelectionByProvider[codex]?.model).toBe("model-y");
    expect(store.getComposerDraft(draftId)?.modelSelectionByProvider[codex]?.options).toEqual(
      shown.options,
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[
        ProviderInstanceId.make("codex-work")
      ],
    ).toEqual(stale);
    expect(store.getComposerDraft(draftId)?.modelSelectionExplicit).not.toBe(true);
    expect(store.getDraftSession(draftId)?.environmentId).not.toBe(a);
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "carries a fallback that was never stored after %s",
  async (path) => {
    const { b, draftId, input, store } = staleStickySetup(false);
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      input.draftThread = store.getDraftSession(draftId);
    }
    await using screen = await render(<ComposerResolvedHarness input={input} />);
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:");
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
    }
    await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:");
    const draft = store.getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(ProviderInstanceId.make("codex"));
    expect(draft?.modelSelectionByProvider[ProviderInstanceId.make("codex")]).toEqual(
      createModelSelection(ProviderInstanceId.make("codex"), "model-y"),
    );
    expect(draft?.prompt).toBe("Keep this prompt");
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "does not revive options the source could not dispatch after %s",
  async (path) => {
    const { b, draftId, input, store } = staleStickySetup(false);
    const codex = ProviderInstanceId.make("codex");
    store.setModelSelection(
      draftId,
      createModelSelection(codex, "model-y", [{ id: "reasoningEffort", value: "xhigh" }]),
    );
    store.setModelSelection(
      draftId,
      createModelSelection(ProviderInstanceId.make("codex-work"), "model-x", [
        { id: "reasoningEffort", value: "xhigh" },
      ]),
    );
    const providersByEnvironment = new Map(input.providersByEnvironment);
    const codexOnB = providersByEnvironment.get(b)![0]!;
    providersByEnvironment.set(b, [
      {
        ...codexOnB,
        models: catalog({ slug: "model-y", capabilities: effortCapabilities("xhigh") }),
      },
      ...providersByEnvironment.get(b)!.slice(1),
    ]);
    const revivedInput = { ...input, providersByEnvironment };
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      revivedInput.draftThread = store.getDraftSession(draftId);
    }
    await using screen = await render(<ComposerResolvedHarness input={revivedInput} />);
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:");
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
    }
    await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:");
    expect(store.getComposerDraft(draftId)?.modelSelectionByProvider[codex]).toEqual(
      createModelSelection(codex, "model-y"),
    );
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "refuses %s when the destination cannot dispatch the shown options",
  async (path) => {
    using toast = vi.spyOn(toastManager, "add");
    const { a, b, draftId, input, store } = staleStickySetup();
    const providersByEnvironment = new Map(input.providersByEnvironment);
    const codexOnB = providersByEnvironment.get(b)![0]!;
    providersByEnvironment.set(b, [
      {
        ...codexOnB,
        models: catalog({ slug: "model-y", capabilities: effortCapabilities("low") }),
      },
      ...providersByEnvironment.get(b)!.slice(1),
    ]);
    const blockedInput = { ...input, providersByEnvironment };
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      blockedInput.draftThread = store.getDraftSession(draftId);
    }
    const onPrepared = vi.fn();
    await using screen = await render(
      <ComposerResolvedHarness input={blockedInput} onPrepared={onPrepared} />,
    );
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high");
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
      await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(false));
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
      expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
    } else {
      expect(resources.candidates).toEqual([a]);
    }
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "keeps an explicit pin when its omitted implicit option dispatches the same during %s",
  async (path) => {
    const { b, draftId, input, store } = staleStickySetup(true, effortAndFastCapabilities);
    const codex = ProviderInstanceId.make("codex");
    const pin = createModelSelection(codex, "model-y", [{ id: "reasoningEffort", value: "high" }]);
    store.setModelSelection(draftId, pin, { explicit: true, replaceOptions: true });
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      input.draftThread = store.getDraftSession(draftId);
    }
    await using screen = await render(<ComposerResolvedHarness input={input} />);
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high,fastMode=false");
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
    }
    await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high,fastMode=false");
    const draft = store.getComposerDraft(draftId);
    expect(draft?.modelSelectionByProvider[codex]).toEqual(pin);
    expect(draft?.modelSelectionExplicit).toBe(true);
    expect(draft?.prompt).toBe("Keep this prompt");
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "keeps an explicit pin that already is the shown selection during %s",
  async (path) => {
    const { b, draftId, input, shown, store } = staleStickySetup();
    const codex = ProviderInstanceId.make("codex");
    store.setModelSelection(draftId, shown, { explicit: true, replaceOptions: true });
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      input.draftThread = store.getDraftSession(draftId);
    }
    await using screen = await render(<ComposerResolvedHarness input={input} />);
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
    }
    await vi.waitFor(() => expect(store.getDraftSession(draftId)?.environmentId).toBe(b));
    await expect
      .element(screen.getByTestId("composer-resolution"))
      .toHaveTextContent("codex:model-y:reasoningEffort=high");
    const draft = store.getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(codex);
    expect(draft?.modelSelectionByProvider[codex]).toEqual(shown);
    expect(draft?.modelSelectionExplicit).toBe(true);
    expect(draft?.prompt).toBe("Keep this prompt");
  },
);

it.each(["first automatic placement", "refresh before send"] as const)(
  "does not move a different explicit model pin during %s",
  async (path) => {
    const { a, b, draftId, input, stale, store } = staleStickySetup();
    store.setModelSelection(draftId, stale, { explicit: true });
    if (path === "first automatic placement") {
      resources.pickedEnvironmentId = b;
      store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
      input.draftThread = store.getDraftSession(draftId);
    }
    const onPrepared = vi.fn();
    await using screen = await render(
      <ComposerResolvedHarness input={input} onPrepared={onPrepared} />,
    );
    if (path === "refresh before send") {
      await screen.getByRole("button", { name: "Send" }).click();
      await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(false));
    } else {
      await act(async () => {});
    }
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    const draft = store.getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(stale.instanceId);
    expect(draft?.modelSelectionByProvider[stale.instanceId]).toEqual(stale);
    expect(draft?.modelSelectionExplicit).toBe(true);
    expect(draft?.prompt).toBe("Keep this prompt");
  },
);

it("checks the models in the send even when the single-model composer used another provider", async () => {
  const routing = setup();
  const { a, b } = routing;
  const input = {
    ...withCatalogs(routing, { a: catalog("one", "two"), b: catalog("one", "two") }),
    selectedProvider: ProviderDriverKind.make("claude"),
    activeProviderInstanceId: ProviderInstanceId.make("claude"),
    modelSelections: ["one", "two"].map((model) => createModelSelection(codex, model)),
  };
  await using screen = await render(<Harness input={input} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]));
});

it("does not dispatch to an unconfirmed machine when no one lists the chosen model", async () => {
  const routing = setup();
  const { a, draftId, store } = routing;
  const onPrepared = vi.fn();
  const input = {
    ...withCatalogs(routing, { a: catalog("gpt-5.4-mini"), b: catalog("gpt-5.4-mini") }),
    modelSelections: [createModelSelection(codex, "gpt-5.4")],
  };
  await using screen = await render(<Harness input={input} onPrepared={onPrepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
  expect(onPrepared).toHaveBeenCalledWith(false);
  expect(resources.refreshSelection).toHaveBeenCalledWith([]);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it.each([true, false])(
  "follows the project's own catalog (available there: %s)",
  async (available) => {
    const routing = setup();
    setUpProjects(routing);
    const { a, b } = routing;
    const input = {
      ...withCatalogs(routing, {
        a: catalog("wanted"),
        b: catalog(available ? "other" : "wanted"),
      }),
      modelSelections: [createModelSelection(codex, "wanted")],
    };
    const remote = input.providersByEnvironment.get(b)![0]!;
    const snapshot = {
      cwd: "/workspace/project",
      checkedAt: remote.checkedAt,
      slashCommands: [],
      skills: [],
      models: catalog(available ? "wanted" : "other"),
    };
    input.providersByEnvironment.set(b, [{ ...remote, workspaceSnapshots: [snapshot] }]);
    await using screen = await render(<Harness input={input} />);
    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() =>
      expect(resources.refreshSelection).toHaveBeenCalledWith(available ? [a, b] : [a]),
    );
  },
);

it.each(["sign-out", "quota", "unreachable"])(
  "keeps the draft in place if the destination changes at send time (%s)",
  async (failure) => {
    using toast = vi.spyOn(toastManager, "add");
    const routing = setup();
    setUpProjects(routing);
    const { a, b, draftId, store } = routing;
    const input = {
      ...withCatalogs(routing, { a: catalog("chosen"), b: catalog("chosen") }),
      modelSelections: [createModelSelection(codex, "chosen")],
    };
    const provider = input.providersByEnvironment.get(b)![0]!;
    resources.refreshAccounts.mockResolvedValueOnce(
      failure === "unreachable"
        ? []
        : [
            {
              ...provider,
              ...(failure === "quota"
                ? {
                    usageLimits: {
                      checkedAt: "2026-12-13T00:00:00.000Z",
                      windows: [
                        {
                          id: "window",
                          kind: "session" as const,
                          label: "5 hour",
                          usedPercent: 100,
                          modelIds: ["chosen"],
                        },
                      ],
                    },
                  }
                : { auth: { status: "unauthenticated" as const } }),
            },
          ],
    );
    const onPrepared = vi.fn();
    await using screen = await render(<Harness input={input} onPrepared={onPrepared} />);
    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
    expect(onPrepared).toHaveBeenCalledWith(false);
    expect(resources.refreshAccounts).toHaveBeenCalledExactlyOnceWith(
      b,
      [provider],
      input.modelSelections,
      "/workspace/project",
    );
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        description: expect.stringContaining(
          failure === "unreachable" ? "couldn’t verify" : "ready for your model selection",
        ),
      }),
    );
  },
);

it("starts scoped catalog scans before the first pick and excludes unconfirmed project models", async () => {
  const routing = setup();
  setUpProjects(routing);
  const { a, b, store, draftId } = routing;
  vi.setSystemTime(new Date("2026-12-13T00:00:02.000Z"));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const base = withCatalogs(routing, { a: catalog("selected"), b: catalog("selected") });
  const account = {
    ...base.providersByEnvironment.get(a)![0]!,
    driver: ProviderDriverKind.make("opencode"),
  };
  const confirmed = {
    cwd: "/workspace/project",
    checkedAt: "2026-12-13T00:00:00.000Z",
    skills: [],
    slashCommands: [],
    models: catalog("selected"),
  };
  store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: null });
  const input = {
    ...base,
    draftThread: store.getDraftSession(draftId),
    selectedProvider: account.driver,
    providersByEnvironment: new Map([
      [a, [{ ...account, workspaceSnapshots: [confirmed] }]],
      [b, [account]],
    ]),
    modelSelections: [createModelSelection(codex, "selected")],
  };
  await using _screen = await render(<Harness input={input} />);
  expect(resources.candidates).toEqual([a]);
  expect(resources.scans).toContainEqual({
    environmentId: b,
    instanceId: account.instanceId,
    cwd: "/workspace/project",
  });
});

it("leaves manual machine choices outside the automatic provider refresh", async () => {
  const routing = setup();
  const input = {
    ...routing.input,
    automaticEnvironment: false,
    modelSelections: [createModelSelection(codex, "chosen")],
  };
  const onPrepared = vi.fn();
  await using screen = await render(<Harness input={input} onPrepared={onPrepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  expect(resources.refreshAccounts).not.toHaveBeenCalled();
  expect(resources.scans).toEqual([]);
});
