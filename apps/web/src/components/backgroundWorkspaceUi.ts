import type {
  BackgroundWorkspaceActInput,
  BackgroundWorkspaceSnapshot,
  BackgroundWorkspaceStopInput,
} from "@t3tools/contracts";

export const activeBackgroundWorkspaceSessions = (
  sessions: ReadonlyArray<BackgroundWorkspaceSnapshot>,
) => sessions.filter((session) => session.state !== "stopped");

export const backgroundWorkspacePauseAction = (
  session: Pick<BackgroundWorkspaceSnapshot, "id" | "state">,
): BackgroundWorkspaceActInput => ({
  sessionId: session.id,
  action: { _tag: session.state === "paused" ? "resume" : "pause" },
});

export const backgroundWorkspaceKillInput = (
  session: Pick<BackgroundWorkspaceSnapshot, "id">,
): BackgroundWorkspaceStopInput => ({ sessionId: session.id, panic: true });
