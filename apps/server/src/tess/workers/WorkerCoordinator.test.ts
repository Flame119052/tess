import { describe, expect, it } from "@effect/vitest";

import {
  ProactiveProgressTracker,
  toSpeech,
  type Announcement,
} from "./ProactiveProgressTracker.ts";
import { DELL, krishayFleet } from "./TestT3.ts";
import { WorkerCoordinator } from "./WorkerCoordinator.ts";

const REQUEST = "the issue the tester reported is on my screen, get it fixed";
const SCREEN = {
  appName: "Google Chrome",
  windowTitle: "Spotify playback skips after an ad · Issue #42 · Flame119052/tess-music",
  url: "https://github.com/Flame119052/tess-music/issues/42",
  selectedText: "Tester: after a Spotify ad the next track is skipped.",
};

const setup = () => {
  const fake = krishayFleet();
  let now = Date.parse("2026-11-29T09:00:00Z");
  const coordinator = new WorkerCoordinator({ backend: fake, now: () => now });
  const spoken: Announcement[] = [];
  const tracker = new ProactiveProgressTracker({
    speak: (announcement) => void spoken.push(announcement),
    now: () => now,
    hourOf: () => 15,
  });
  coordinator.onTransition((transition) => tracker.handle(transition));
  return {
    fake,
    coordinator,
    tracker,
    spoken,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

describe("WorkerCoordinator", () => {
  it("matches the repository on screen, starts there, and announces a clean completion", async () => {
    const { fake, coordinator, spoken } = setup();
    const match = await coordinator.pickRepo(REQUEST, SCREEN);
    expect(match.best?.spokenName).toBe("Tess Music");
    const project = await coordinator.choosePlacement(match.best!, REQUEST);
    const worker = await coordinator.launch({
      project,
      task: "Fix the Spotify ad skip.",
      ownerRequest: `  ${REQUEST}\nLeave ‘skip’  lowercase.  `,
      screen: SCREEN,
    });

    const launch = fake.calls.find((call) => call.method === "launchWorker")?.input as {
      projectId: string;
      message: string;
      environmentId?: string;
    };
    expect(launch.projectId).toBe("p-music");
    expect(launch.environmentId).toBeUndefined();
    expect(launch.message).toContain("github.com/Flame119052/tess-music/issues/42");
    expect(launch.message).toContain("Tess's summary:\nTask: Fix the Spotify ad skip.");
    expect(
      launch.message.endsWith(
        `Owner's request (verbatim):\n  ${REQUEST}\nLeave ‘skip’  lowercase.  `,
      ),
    ).toBe(true);

    fake.complete(
      worker.threadId,
      "Playback no longer skips the next track after an ad. I reproduced it with a fake ad and the new test passes.",
      [["src/player/adGuard.ts", 12, 3]],
    );
    await coordinator.refresh();
    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.text).toBe(
      "The Tess Music fix is done. Playback no longer skips the next track after an ad.",
    );
  });

  it("reports the receiving run when the newest worker send was folded", async () => {
    const { fake, coordinator } = setup();
    const match = await coordinator.pickRepo(REQUEST, SCREEN);
    const project = await coordinator.choosePlacement(match.best!, REQUEST);
    const worker = await coordinator.launch({ project, task: "Fix playback." });
    fake.complete(worker.threadId, "Playback fixed.", []);

    const readThread = fake.readThread.bind(fake);
    fake.readThread = async (input) => {
      const read = await readThread(input);
      const receivingRun = read.recentRuns[0]!;
      const foldedRun = {
        runId: "folded-followup",
        status: "folded" as const,
        foldedIntoRunId: receivingRun.runId,
        completedAt: receivingRun.completedAt,
      };
      return {
        ...read,
        thread: { ...read.thread, latestRunId: foldedRun.runId, status: "cancelled" },
        recentRuns: [foldedRun, ...read.recentRuns],
      };
    };

    await coordinator.refresh();
    expect(worker.phase).toBe("completed");
    expect(worker.summary).toBe("Playback fixed.");
  });

  it("treats approvals and questions as urgent worker states", async () => {
    const { fake, coordinator, spoken } = setup();
    const match = await coordinator.pickRepo("fix this in T3 Code", SCREEN);
    const project = await coordinator.choosePlacement(match.best!, "fix this in T3 Code");
    const worker = await coordinator.launch({ project, task: "Fix the provider probe crash." });

    fake.requestApproval(worker.threadId, "command");
    await coordinator.refresh();
    expect(worker.phase).toBe("waiting_for_approval");
    expect(spoken.at(-1)?.text).toBe("The T3 Code fix needs your OK to run a command.");
    expect(spoken.at(-1)?.urgent).toBe(true);

    fake.resume(worker.threadId);
    fake.ask(worker.threadId, "Should old cards without a due date count as due today");
    await coordinator.refresh();
    expect(worker.phase).toBe("needs_input");
    expect(spoken.at(-1)?.text).toContain("has a question");
  });

  it("asks for clarification instead of launching when no repository matches", async () => {
    const { fake, coordinator } = setup();
    const match = await coordinator.pickRepo("fix the bug");
    expect(match.needsClarification).toBe(true);
    expect(match.question).toBe("Which project should I do this in?");
    expect(fake.calls.some((call) => call.method === "launchWorker")).toBe(false);
  });

  it("uses machine load for placement and refuses a Dell worktree explicitly", async () => {
    const { fake, coordinator } = setup();
    fake.setLoad(null, { loadAvg1: 9 });
    fake.setLoad(DELL, { loadAvg1: 1 });
    const match = await coordinator.pickRepo(REQUEST, SCREEN);
    const project = await coordinator.choosePlacement(match.best!, REQUEST);
    expect(project.environmentId).toBe(DELL);
    await expect(
      coordinator.launch({ project, task: "Fix it", workspace: "worktree" }),
    ).rejects.toThrow(/separate checkout on the Dell/);
  });

  it("discovers observed threads and stops them with the native stop flag", async () => {
    const { fake, coordinator } = setup();
    fake.addThread(null, "p-kstack", "Someone else's run");
    await coordinator.refresh();
    const observed = coordinator.list()[0]!;
    expect(observed.origin).toBe("observed");
    const stopped = await coordinator.stop(observed.handle, "he asked");
    expect(stopped.result.status).toBe("interrupt_requested");
    const stop = fake.calls.find((call) => call.method === "stopWorker")?.input as {
      stop: boolean;
    };
    expect(stop.stop).toBe(true);
  });

  it("keeps local work visible when the Dell is unreachable", async () => {
    const { fake, coordinator } = setup();
    fake.setDown(DELL, true);
    const match = await coordinator.pickRepo(REQUEST, SCREEN);
    expect(match.best?.spokenName).toBe("Tess Music");
    expect(coordinator.unreachableMachines()).toContain("the Dell");
  });

  it("strips links, ids, hashes, code, and paths from spoken worker text", () => {
    expect(
      toSpeech(
        "Fixed in `apps/web/src/Chat.tsx` (commit 3f9a2c1d) see https://github.com/x/y/pull/1 thread 6f1c2a9e-1111-4222-8333-944455556666.",
      ),
    ).toBe("Fixed in Chat (commit) see thread.");
  });
});
