import {
  formatSubagentDisplayTitle,
  isSubagentResultNotDelivered,
  isSubagentStopPending,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentCardPreview,
  subagentResultNotDeliveredLabel,
  subagentStopPendingLabel,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isActiveSubagentStatus,
  promptTitle,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { remoteChildPendingRequests } from "@t3tools/client-runtime/state/threads";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import { REASONING_EFFORT_OPTION_IDS } from "@t3tools/client-runtime/state/thread-execution";
import type {
  EnvironmentId,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type SubagentRowTone = "working" | "completed" | "failed" | "stopped";

/**
 * Where a notification row's agent opens, resolved exactly like an agents-list row:
 * directly in its own environment when this app is connected there, otherwise read
 * through the parent environment that links to it. Null when the notice names no child.
 */
export function resolveNotificationOpenTarget(input: {
  readonly childThreadId: ThreadId | null;
  readonly remoteChild: OrchestrationV2RemoteTaskChild | undefined;
  readonly parentEnvironmentId: EnvironmentId;
  readonly ownConnection: (
    environmentId: EnvironmentId,
  ) => { readonly connected: boolean } | undefined;
  readonly isLinked: (environmentId: EnvironmentId) => boolean;
}): SubagentThreadTarget | null {
  return subagentThreadTarget(
    { childThreadId: input.childThreadId, remoteChild: input.remoteChild },
    input.parentEnvironmentId,
    input.ownConnection,
    input.isLinked,
  );
}

export interface SubagentRowPresentation {
  readonly title: string;
  readonly detail: string | null;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly live: boolean;
  readonly canOpenThread: boolean;
  /** The linked environment the task runs in, when it runs in one. */
  readonly runsOn: string | null;
}

function rowTitle(
  subagent: Pick<OrchestrationV2Subagent, "title" | "prompt">,
  resolve: MessageResolver,
): string {
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  if (prompt.length === 0) return resolve(msg("Subagent"));
  return promptTitle(prompt);
}

function rowTone(status: OrchestrationV2Subagent["status"]): SubagentRowTone {
  if (isActiveSubagentStatus(status)) return "working";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

function rowStatusLabel(
  status: OrchestrationV2Subagent["status"],
  resolve: MessageResolver,
): string {
  switch (status) {
    case "pending":
    case "running":
      return resolve(msg({ context: "agent status" })`Working`);
    case "waiting":
      return resolve(msg({ context: "agent status" })`Waiting`);
    case "idle":
      return resolve(msg({ context: "agent status" })`Idle`);
    case "completed":
      return resolve(msg({ context: "agent status" })`Completed`);
    case "failed":
      return resolve(msg({ context: "agent status" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "agent status" })`Cancelled`);
    case "interrupted":
      return resolve(msg({ context: "agent status" })`Interrupted`);
  }
}

export function resolveSubagentRowPresentation(
  subagent: Pick<
    OrchestrationV2Subagent,
    "title" | "prompt" | "status" | "progress" | "result" | "childThreadId" | "remoteChild"
  >,
  canOpenRemote = false,
  resolve: MessageResolver = m,
): SubagentRowPresentation {
  const live = isActiveSubagentStatus(subagent.status);
  // A linked child seen only through the parent carries its wait on the task itself;
  // opening the row still goes through the child's own (possibly read-only) view.
  const pending =
    live && subagent.childThreadId === null
      ? remoteChildPendingRequests(subagent.remoteChild)
      : null;
  const stopPending = isSubagentStopPending(subagent.remoteChild, subagent.status);
  const resultNotDelivered = isSubagentResultNotDelivered(subagent.remoteChild, subagent.status);
  // A question and an approval can overlap; neither masks the other. A question the
  // run works past (blocking: false) is only a note, not a blocked child.
  const needsApproval = pending?.approval === true;
  const needsBlockingInput = pending?.blockingUserInput === true;
  const needsAsyncInput = pending?.userInput === true && !needsBlockingInput;
  const attentionLabel = needsApproval
    ? needsBlockingInput
      ? `${resolve(msg`Needs approval`)} · ${resolve(msg`Needs input`)}`
      : resolve(msg`Needs approval`)
    : needsBlockingInput
      ? resolve(msg`Needs input`)
      : null;
  const preview = subagentCardPreview(subagent);
  return {
    title: rowTitle(subagent, resolve),
    detail: needsAsyncInput
      ? preview
        ? `${preview} · ${resolve(msg`Needs input`)}`
        : resolve(msg`Needs input`)
      : preview,
    statusLabel: stopPending
      ? subagentStopPendingLabel(resolve)
      : resultNotDelivered
        ? subagentResultNotDeliveredLabel(subagent.status, resolve)
        : (attentionLabel ?? rowStatusLabel(subagent.status, resolve)),
    tone: stopPending ? "working" : rowTone(subagent.status),
    live,
    canOpenThread:
      subagent.childThreadId !== null || (subagent.remoteChild !== undefined && canOpenRemote),
    runsOn: subagent.remoteChild?.label ?? null,
  };
}

export type WorkflowRailTone = SubagentRowTone | "queued";

export interface WorkflowRailItem {
  readonly key: string;
  readonly title: string;
  readonly members: ReadonlyArray<RuntimeSubagent>;
  readonly completedCount: number;
  readonly tone: WorkflowRailTone;
}

function railTone(members: ReadonlyArray<RuntimeSubagent>): WorkflowRailTone {
  if (members.every((member) => member.status === "pending")) return "queued";
  if (members.some((member) => isActiveSubagentStatus(member.status) || member.status === "idle")) {
    return "working";
  }
  if (members.some((member) => member.status === "failed")) return "failed";
  return members.every((member) => member.status === "completed") ? "completed" : "stopped";
}

export function workflowRail(
  group: SubagentWorkflowGroup,
  resolve: MessageResolver = m,
): ReadonlyArray<WorkflowRailItem> {
  const items = group.phases.map((phase) => ({
    key: String(phase.index),
    title: phase.title,
    members: phase.members,
  }));
  if (group.unphasedMembers.length > 0) {
    items.push({
      key: "unphased",
      title:
        items.length === 0
          ? resolve(msg("Agents"))
          : resolve(msg({ context: "group of agents outside any workflow phase" })`Other`),
      members: group.unphasedMembers,
    });
  }
  return items.map((item) => ({
    ...item,
    completedCount: item.members.filter((member) => member.status === "completed").length,
    tone: railTone(item.members),
  }));
}

export function nextWorkflowSelection(
  rail: ReadonlyArray<WorkflowRailItem>,
  selected: string | null,
  tapped?: string,
): string | null {
  const open = rail.some((item) => item.key === selected) ? selected : null;
  if (tapped !== undefined) return tapped === open ? null : tapped;
  if (open !== null) return null;
  const filled = rail.filter((item) => item.members.length > 0);
  return (
    (
      filled.find((item) => item.tone === "working") ??
      filled.find((item) => item.tone === "failed") ??
      filled.at(-1)
    )?.key ?? null
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function workflowMemberMetadata(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  provider: Pick<ServerProvider, "driver" | "models"> | undefined,
  resolve: MessageResolver = m,
) {
  const model = member.model?.trim()
    ? resolveSubagentMetadata({ model: member.model, provider }, resolve).modelLabel
    : null;
  const slug = provider
    ? resolveSelectableModel(provider.driver, member.model, provider.models)
    : null;
  const effortChoice = provider?.models
    .find((candidate) => candidate.slug === slug)
    ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(descriptor.id))
        ? descriptor.options
        : [],
    )
    .find((option) => option.id === member.effort);
  return {
    model,
    effort: member.effort ? (effortChoice?.label ?? capitalize(member.effort)) : null,
    speed: member.speed ? capitalize(member.speed) : null,
    fast: member.speed === "fast",
  };
}

export function workflowMemberDetail(
  member: Pick<RuntimeSubagent, "status" | "progress" | "result" | "error">,
) {
  return {
    detail: subagentCardPreview(member),
    error: member.status === "failed" ? subagentCardDetail(member.error) : null,
  };
}
