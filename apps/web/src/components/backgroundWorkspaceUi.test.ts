import { expect, it } from "vite-plus/test";

import type { BackgroundWorkspaceSnapshot } from "@t3tools/contracts";

import {
  activeBackgroundWorkspaceSessions,
  backgroundWorkspaceKillInput,
  backgroundWorkspacePauseAction,
} from "./backgroundWorkspaceUi";

const session = (state: BackgroundWorkspaceSnapshot["state"], id = `workspace-${state}`) =>
  ({ id, state }) as BackgroundWorkspaceSnapshot;

it("shows only workspace sessions that have not stopped", () => {
  expect(
    activeBackgroundWorkspaceSessions([
      session("running"),
      session("paused"),
      session("stopping"),
      session("failed"),
      session("stopped"),
    ]).map((entry) => entry.id),
  ).toEqual(["workspace-running", "workspace-paused", "workspace-stopping", "workspace-failed"]);
});

it("maps the visible pause control to pause or resume", () => {
  expect(backgroundWorkspacePauseAction(session("running", "workspace-1"))).toEqual({
    sessionId: "workspace-1",
    action: { _tag: "pause" },
  });
  expect(backgroundWorkspacePauseAction(session("paused", "workspace-1"))).toEqual({
    sessionId: "workspace-1",
    action: { _tag: "resume" },
  });
});

it("maps the kill switch to a panic stop for the visible session only", () => {
  expect(backgroundWorkspaceKillInput(session("running", "workspace-1"))).toEqual({
    sessionId: "workspace-1",
    panic: true,
  });
});
