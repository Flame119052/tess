import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { environmentSession } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useComposerSend } from "./useComposerSend";

class SendRefused extends Schema.TaggedError<SendRefused>()("SendRefused", {}) {}
type SendFailure = RpcClientError.RpcClientError | SendRefused;

const state = {
  startTurnCalls: [] as Array<{
    readonly threadId: string;
    readonly message: { readonly messageId: string; readonly text: string };
    readonly commandId?: string;
  }>,
  results: [] as Array<Effect.Effect<void, SendFailure>>,
};

const sessionState = AsyncResult.success({
  authenticated: true,
  scopes: [AuthOrchestrationOperateScope],
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
} as const satisfies AuthSessionState);
const sessionStateAtom = Atom.make(sessionState);
const ok: Effect.Effect<void> = Effect.void;

function setup() {
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockImplementation((() => sessionStateAtom) as never);
  const startTurn = vi.spyOn(threadEnvironment.startTurn, "run").mockImplementation(((
    _registry: unknown,
    value: { readonly input: (typeof state.startTurnCalls)[number] },
  ) => {
    state.startTurnCalls.push(value.input);
    return state.results.shift() ?? ok;
  }) as never);
  return {
    [Symbol.dispose]() {
      startTurn.mockRestore();
      session.mockRestore();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

const environmentId = EnvironmentId.make("environment-retry");
const projectId = "project-retry" as never;
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = createModelSelection(providerInstanceId, "gpt-5.5", []);

function sendContext(prompt: () => string) {
  return {
    answeringPendingUserInput: false,
    shownPendingApprovalIds: [],
    prompt: prompt(),
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    selectedPromptEffort: null,
    selectedModelSelection: modelSelection,
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedModel: "gpt-5.5",
    selectedProviderModels: [],
  };
}

function makeHarness(threadKey: string) {
  const threadId = ThreadId.make(`thread-${threadKey}`);
  const target = scopeThreadRef(environmentId, threadId);
  const routeThreadKey = scopedThreadKey(target);
  const promptRef = { current: "Retry me" };
  const composerRef: ComposerHandleRef = {
    current: {
      getSendContext: () => sendContext(() => promptRef.current),
      validateProviderInput: () => true,
      hasPendingAttachments: () => false,
      resetCursorState: () => undefined,
    } as never,
  };
  const noop = () => undefined;
  const control = { failSettings: false };
  const input = {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef: { current: routeThreadKey },
    draftId: null,
    draftThread: null,
    activeThread: {
      id: threadId,
      environmentId,
      title: "Retry thread",
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      activeProviderThreadId: "provider-thread",
    },
    activeThreadKey: routeThreadKey,
    activeThreadBranch: null,
    activeProject: {
      id: projectId,
      environmentId,
      title: "Retry project",
      workspaceRoot: "/tmp/retry",
    },
    activeProjectIsScratch: false,
    activeProjectDefaultModelSelection: modelSelection,
    activeMessageCount: 1,
    isServerThread: true,
    isLocalDraftThread: false,
    isGitRepo: true,
    knownIsGitRepo: true,
    phase: "idle",
    runtimeMode: "full-access",
    sendEnvMode: "local",
    worktreeRepositories: undefined,
    startFromOrigin: false,
    localCheckoutBranchMismatch: null,
    logicalProjectEnvironments: [],
    providerInstanceEntries: [],
    composerRef,
    composerDraftTarget: target,
    promptRef,
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    feedbackUploadsInFlightRef: { current: new Set<string>() },
    queuedRunEdit: { isEditing: false, saveEdit: async () => undefined },
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    isSendBusy: false,
    sendQueuesBehindSetup: false,
    isDraftHeroState: false,
    panelAnimationsActive: false,
    panelAnimationDurationMs: 0,
    keepFullHistory: true,
    freshSessionAvailable: false,
    resumeCompactionTokens: null,
    usageLimitsKey: null,
    usageLimitsOffered: false,
    openUsageLimits: () => false,
    clearUsageLimitsFor: noop,
    needsLoadBalancing: false,
    loadBalancing: { pending: false, noModelMatch: false, failed: false, environmentId: null },
    refreshBeforeSend: () => null,
    readPendingEnvironmentChange: () => null,
    pendingApprovals: [],
    respondingRequestIds: [],
    activePendingUserInput: null,
    onAdvanceActivePendingUserInput: noop,
    onRespondToApproval: async () => undefined,
    beginLocalDispatch: noop,
    resetLocalDispatch: noop,
    beginWorktreeSetup: noop,
    captureDraftHeroComposerRect: noop,
    setDockedDraftHeroThreadKey: noop,
    setSetupQueueSendThreadKey: noop,
    setOptimisticUserMessages: noop,
    optimisticBlobPreviews: { track: noop, release: noop },
    setFeedbackSubmissionsByThreadKey: noop,
    setThreadError: noop,
    setKeepFullHistory: noop,
    anchorNewTurn: noop,
    acknowledgeActiveThreadWoke: noop,
    onSideChat: undefined,
    sideChatDisabledReason: null,
    handleNewThreadInActiveProject: noop,
    persistThreadSettingsForNextTurn: async () =>
      control.failSettings
        ? AsyncResult.failure(Cause.fail(new Error("settings failed")))
        : AsyncResult.success(undefined),
    linkCheckoutPullRequest: noop,
  } as unknown as Parameters<typeof useComposerSend>[0];
  return { target, input, promptRef, threadId, control };
}

function Harness(props: {
  readonly input: Parameters<typeof useComposerSend>[0];
  readonly ready: (send: ReturnType<typeof useComposerSend>) => void;
}) {
  const send = useComposerSend(props.input);
  useEffect(() => {
    props.ready(send);
  });
  return null;
}

async function send(sendRef: { current: ReturnType<typeof useComposerSend> | null }) {
  await act(async () => {
    await sendRef.current!.onSend();
  });
}

function interrupted(): Effect.Effect<never, SendFailure> {
  return Effect.interrupt;
}

function lostConnection(): Effect.Effect<never, RpcClientError.RpcClientError> {
  return Effect.fail(
    new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({
        message: "socket closed",
        cause: new Error("socket closed"),
      }),
    }),
  );
}

function refused(): Effect.Effect<never, SendRefused> {
  return Effect.fail(new SendRefused());
}

async function renderHarness(threadKey: string) {
  state.startTurnCalls.length = 0;
  state.results.length = 0;
  const harness = makeHarness(threadKey);
  useComposerDraftStore.getState().clearComposerContent(harness.target);
  useComposerDraftStore.getState().setPrompt(harness.target, "Retry me");
  const sendRef: { current: ReturnType<typeof useComposerSend> | null } = { current: null };
  const screen = await render(
    <Harness
      input={harness.input}
      ready={(send) => {
        sendRef.current = send;
      }}
    />,
  );
  return {
    ...harness,
    sendRef,
    screen,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
    },
  };
}

async function withHarness(
  threadKey: string,
  run: (ctx: Awaited<ReturnType<typeof renderHarness>>) => Promise<void>,
) {
  using _setup = setup();
  await using ctx = await renderHarness(threadKey);
  await run(ctx);
}

it("reuses the message id and command id when retrying an interrupted send", async () => {
  await withHarness("interrupted-retry", async (ctx) => {
    state.results.push(interrupted(), ok);
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);
    const first = state.startTurnCalls[0]!;
    expect(first.message.messageId).toBeTruthy();
    expect(first.commandId).toBeTruthy();
    expect(useComposerDraftStore.getState().getComposerDraft(ctx.target)?.prompt).toBe("Retry me");

    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const second = state.startTurnCalls[1]!;
    expect(second.message.messageId).toBe(first.message.messageId);
    expect(second.commandId).toBe(first.commandId);
  });
});

it("reuses the message id and command id when retrying after a lost reply", async () => {
  await withHarness("lost-reply-retry", async (ctx) => {
    state.results.push(lostConnection(), ok);
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);
    const first = state.startTurnCalls[0]!;

    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const second = state.startTurnCalls[1]!;
    expect(second.message.messageId).toBe(first.message.messageId);
    expect(second.commandId).toBe(first.commandId);
  });
});

it("starts a fresh send after a definite failure", async () => {
  await withHarness("definite-failure", async (ctx) => {
    state.results.push(refused(), ok);
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);
    const first = state.startTurnCalls[0]!;

    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const second = state.startTurnCalls[1]!;
    expect(first.commandId).toBeTruthy();
    expect(second.message.messageId).not.toBe(first.message.messageId);
    expect(second.commandId).not.toBe(first.commandId);
  });
});

it("starts a fresh send when the restored draft changes before retrying", async () => {
  await withHarness("edited-draft", async (ctx) => {
    state.results.push(interrupted(), ok);
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);
    const first = state.startTurnCalls[0]!;

    useComposerDraftStore.getState().setPrompt(ctx.target, "Retry me, edited");
    ctx.promptRef.current = "Retry me, edited";
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const second = state.startTurnCalls[1]!;
    expect(second.message.text).toContain("Retry me, edited");
    expect(second.message.messageId).not.toBe(first.message.messageId);
    expect(second.commandId).not.toBe(first.commandId);
  });
});

it("clears the preserved ids once a send is confirmed", async () => {
  await withHarness("confirmed-clear", async (ctx) => {
    state.results.push(interrupted(), ok, ok);
    await send(ctx.sendRef);
    const first = state.startTurnCalls[0]!;

    await send(ctx.sendRef);
    const confirmed = state.startTurnCalls[1]!;
    expect(confirmed.message.messageId).toBe(first.message.messageId);
    expect(confirmed.commandId).toBe(first.commandId);

    useComposerDraftStore.getState().setPrompt(ctx.target, "Retry me");
    ctx.promptRef.current = "Retry me";
    await send(ctx.sendRef);
    const next = state.startTurnCalls[2]!;
    expect(next.message.messageId).not.toBe(first.message.messageId);
    expect(next.commandId).not.toBe(first.commandId);
  });
});

it("starts a fresh send after the restored draft is cleared and the same text typed again", async () => {
  await withHarness("cleared-draft", async (ctx) => {
    state.results.push(interrupted(), ok);
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);
    const first = state.startTurnCalls[0]!;

    useComposerDraftStore.getState().clearComposerContent(ctx.target);
    useComposerDraftStore.getState().setPrompt(ctx.target, "Retry me");
    ctx.promptRef.current = "Retry me";
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const second = state.startTurnCalls[1]!;
    expect(second.message.messageId).not.toBe(first.message.messageId);
    expect(second.commandId).not.toBe(first.commandId);
  });
});

it("keeps the preserved ids when a retry fails before reaching the server", async () => {
  await withHarness("pre-dispatch-failure", async (ctx) => {
    state.results.push(interrupted(), ok, ok);
    await send(ctx.sendRef);
    const first = state.startTurnCalls[0]!;

    ctx.control.failSettings = true;
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(1);

    ctx.control.failSettings = false;
    await send(ctx.sendRef);
    expect(state.startTurnCalls).toHaveLength(2);
    const retried = state.startTurnCalls[1]!;
    expect(retried.message.messageId).toBe(first.message.messageId);
    expect(retried.commandId).toBe(first.commandId);
  });
});

it("starts a fresh send after switching draft targets and coming back", async () => {
  using _setup = setup();
  await using ctx = await renderHarness("target-change");
  state.results.push(interrupted(), ok);
  await send(ctx.sendRef);
  expect(state.startTurnCalls).toHaveLength(1);
  const first = state.startTurnCalls[0]!;

  const ready = (send: ReturnType<typeof useComposerSend>) => {
    ctx.sendRef.current = send;
  };
  const other = makeHarness("other-target");
  await ctx.screen.rerender(<Harness input={other.input} ready={ready} />);
  await ctx.screen.rerender(<Harness input={ctx.input} ready={ready} />);
  await send(ctx.sendRef);
  expect(state.startTurnCalls).toHaveLength(2);
  const second = state.startTurnCalls[1]!;
  expect(second.message.messageId).not.toBe(first.message.messageId);
  expect(second.commandId).not.toBe(first.commandId);
});

it("generates a command id for each send", async () => {
  await withHarness("always-command-id", async (ctx) => {
    state.results.push(ok, ok);
    await send(ctx.sendRef);
    const first = state.startTurnCalls[0]!;
    expect(typeof first.commandId).toBe("string");

    useComposerDraftStore.getState().setPrompt(ctx.target, "Another message");
    ctx.promptRef.current = "Another message";
    await send(ctx.sendRef);
    const second = state.startTurnCalls[1]!;
    expect(typeof second.commandId).toBe("string");
    expect(second.commandId).not.toBe(first.commandId);
  });
});
