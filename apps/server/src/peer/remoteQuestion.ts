import { reportLabel } from "@t3tools/provider-core/server/notification";

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
  blocking = true,
) {
  const situation = blocking
    ? `Delegated task ${taskId} is blocked on a question.`
    : `Delegated task ${taskId} asked a question and is still working.`;
  return `${situation} Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`;
}

export function remoteQuestionSummary(task: {
  readonly title: string | null;
  readonly prompt: string;
}) {
  const label = reportLabel(task.title?.trim() || task.prompt);
  return `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`;
}

export function remoteQuestionPrefix(input: {
  readonly parentThreadId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly taskId: string;
}) {
  const key = [input.parentThreadId, input.environmentId, input.threadId, input.taskId]
    .map(encodeURIComponent)
    .join(":");
  return `remote-question:${key}:`;
}

export function remoteQuestionIds(input: {
  readonly parentThreadId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly requestId: string;
}) {
  const key = `${remoteQuestionPrefix(input)}${input.requestId}`;
  return {
    messageId: `message:${key}`,
    commandId: `server:${key}`,
    cancelCommandId: `cancel:${key}`,
  } as const;
}
