// oxlint-disable effecttsgo/crypto-random-uuid -- The standalone test client issues command IDs without an Effect runtime.
const randomUUID = () => globalThis.crypto.randomUUID();

import type {
  T3LaunchInput,
  T3LaunchResult,
  T3Project,
  T3RunStatus,
  T3SendInput,
  T3SendResult,
  T3StopInput,
  T3StopResult,
  T3ThreadDetail,
  T3ThreadListItem,
  T3ThreadReadResult,
  T3ThreadRun,
  T3ThreadStatus,
  T3TimelineItem,
} from "./T3Contracts.ts";
import type { MachineLoad, T3WorkerBackend } from "./WorkerCoordinator.ts";

export const DELL = "b9495a63-da72-4d7a-a471-69a32927a20c";
const ISO = "2026-11-29T15:00:00.000Z";

type FakeThread = {
  detail: T3ThreadDetail;
  createdAt: string;
  parentThreadId: string | null;
  runs: T3ThreadRun[];
  items: T3TimelineItem[];
};

type FakeEnvironment = {
  projects: T3Project[];
  threads: Map<string, FakeThread>;
  load: MachineLoad | null;
  down: boolean;
};

function project(id: string, title: string, workspaceRoot: string, slug: string | null): T3Project {
  return {
    id,
    title,
    workspaceRoot,
    repositoryIdentity: slug
      ? {
          canonicalKey: `github.com/${slug.toLowerCase()}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `git@github.com:${slug}.git`,
          },
          webUrl: `https://github.com/${slug}`,
          ...(slug.split("/")[0] === undefined ? {} : { owner: slug.split("/")[0] }),
          ...(slug.split("/")[1] === undefined ? {} : { name: slug.split("/")[1] }),
        }
      : null,
    archivedAt: null,
    deletedAt: null,
  };
}

/** Krishay's projects as T3 registers them on the iMac and the Dell. */
export function krishayFleet(): FakeT3 {
  const fake = new FakeT3();
  fake.setProjects(null, [
    project("p-t3", "t3code", "/Users/krishay/Developer/t3code", "Flame119052/t3code"),
    project(
      "p-music",
      "tess-music",
      "/Users/krishay/Developer/tess-music",
      "Flame119052/tess-music",
    ),
    project(
      "p-verity",
      "study-command-center",
      "/Users/krishay/Developer/study-command-center",
      "Flame119052/study-command-center",
    ),
    project("p-kstack", "kstack", "/Users/krishay/Developer/kstack", "Flame119052/kstack"),
    project("p-tessa", "tessa", "/Users/krishay/Developer/tessa", null),
    project("p-lira", "Lira-Dev", "/Users/krishay/Projects/Lira-Dev", null),
  ]);
  fake.setProjects(DELL, [
    project(
      "mcp:80fa9f8c-65e4-440b-8607-b9ba8c191c21",
      "tess-music",
      "/home/krish/Developer/tess-music",
      "Flame119052/tess-music",
    ),
    project("dell-t3", "t3code", "/home/krish/Developer/t3code", "Flame119052/t3code"),
    project("dell-server", "dell-server", "/home/krish/Developer/dell-server", null),
  ]);
  return fake;
}

export class FakeT3 implements T3WorkerBackend {
  calls: Array<{ method: string; input: unknown }> = [];
  #envs = new Map<string, FakeEnvironment>();
  #position = 0;

  #env(environmentId: string | null | undefined): FakeEnvironment {
    const key = environmentId ?? "local";
    let env = this.#envs.get(key);
    if (!env) {
      env = { projects: [], threads: new Map(), load: null, down: false };
      this.#envs.set(key, env);
    }
    return env;
  }

  #up(environmentId: string | undefined): FakeEnvironment {
    const env = this.#env(environmentId);
    if (env.down) throw new Error(`environment ${environmentId} is unreachable`);
    return env;
  }

  #thread(threadId: string): FakeThread {
    for (const env of this.#envs.values()) {
      const thread = env.threads.get(threadId);
      if (thread) return thread;
    }
    throw new Error(`no thread ${threadId}`);
  }

  setProjects(environmentId: string | null, projects: T3Project[]): void {
    this.#env(environmentId).projects = projects;
  }

  setLoad(environmentId: string | null, load: MachineLoad | null): void {
    this.#env(environmentId).load = load;
  }

  setDown(environmentId: string | null, down: boolean): void {
    this.#env(environmentId).down = down;
  }

  #item(
    thread: FakeThread,
    type: string,
    status: T3TimelineItem["status"],
    text: string | null,
    title: string | null = null,
  ) {
    const item: T3TimelineItem = {
      position: ++this.#position,
      itemId: randomUUID(),
      runId: thread.detail.activeRunId ?? thread.detail.latestRunId,
      type,
      status,
      title,
      text,
      updatedAt: ISO,
    };
    thread.items.push(item);
    return item;
  }

  #startRun(thread: FakeThread, message: string): string {
    const runId = randomUUID();
    thread.runs.unshift({ runId, status: "running", completedAt: null });
    thread.detail.status = "running";
    thread.detail.activeRunId = runId;
    thread.detail.latestRunId = runId;
    this.#item(thread, "user_message", "completed", message);
    return runId;
  }

  #finishRun(thread: FakeThread, status: T3RunStatus): void {
    const run = thread.runs[0]!;
    run.status = status;
    run.completedAt = ISO;
    thread.detail.status = "idle";
    thread.detail.activeRunId = null;
    thread.detail.pendingRequestCount = 0;
    for (const item of thread.items)
      if (item.status === "pending" || item.status === "waiting") item.status = "completed";
  }

  /** A thread someone else started, already running. */
  addThread(
    environmentId: string | null,
    projectId: string,
    title: string,
    status: T3ThreadStatus = "running",
  ): string {
    const threadId = randomUUID();
    const thread: FakeThread = {
      detail: {
        threadId,
        projectId,
        title,
        link: `tess://threads/${threadId}`,
        status: "idle",
        latestRunId: null,
        activeRunId: null,
        providerInstanceId: "codex",
        model: "gpt-6.1-sol",
        branch: "main",
        worktreePath: null,
        pendingRequestCount: 0,
        updatedAt: ISO,
      },
      createdAt: ISO,
      parentThreadId: null,
      runs: [],
      items: [],
    };
    this.#env(environmentId).threads.set(threadId, thread);
    if (status !== "idle") this.#startRun(thread, title);
    return threadId;
  }

  complete(threadId: string, reply: string, files: Array<[string, number, number]> = []): void {
    const thread = this.#thread(threadId);
    for (const [file, added, removed] of files)
      this.#item(thread, "file_change", "completed", `${file}\n+${added} -${removed}\n@@ diff @@`);
    this.#item(thread, "assistant_message", "completed", reply);
    this.#finishRun(thread, "completed");
  }

  fail(threadId: string, message: string): void {
    const thread = this.#thread(threadId);
    this.#item(thread, "error", "failed", message);
    this.#finishRun(thread, "failed");
  }

  requestApproval(threadId: string, prompt: string): void {
    const thread = this.#thread(threadId);
    thread.detail.status = "waiting";
    thread.runs[0]!.status = "waiting";
    thread.detail.pendingRequestCount += 1;
    this.#item(thread, "approval_request", "pending", prompt, "Approval");
  }

  ask(threadId: string, question: string): void {
    const thread = this.#thread(threadId);
    thread.detail.status = "waiting";
    thread.runs[0]!.status = "waiting";
    thread.detail.pendingRequestCount += 1;
    this.#item(
      thread,
      "user_input_request",
      "pending",
      JSON.stringify([{ id: "q1", header: "Question", question, options: [] }]),
    );
  }

  resume(threadId: string): void {
    const thread = this.#thread(threadId);
    for (const item of thread.items) if (item.status === "pending") item.status = "completed";
    thread.detail.status = "running";
    thread.runs[0]!.status = "running";
    thread.detail.pendingRequestCount = 0;
  }

  thread(threadId: string): FakeThread {
    return this.#thread(threadId);
  }

  async listProjects(input: { environmentId?: string }) {
    this.calls.push({ method: "listProjects", input });
    return { projects: this.#up(input.environmentId).projects };
  }

  async listThreads(input: Parameters<T3WorkerBackend["listThreads"]>[0]) {
    this.calls.push({ method: "listThreads", input });
    const threads: T3ThreadListItem[] = [...this.#up(input.environmentId).threads.values()]
      .filter((t) => !input.statuses || input.statuses.includes(t.detail.status))
      .map((t) => ({
        threadId: t.detail.threadId,
        projectId: t.detail.projectId,
        title: t.detail.title,
        ...(t.detail.link === undefined ? {} : { link: t.detail.link }),
        status: t.detail.status,
        latestRunId: t.detail.latestRunId,
        providerInstanceId: t.detail.providerInstanceId,
        model: t.detail.model,
        parentThreadId: t.parentThreadId,
        relationshipToParent: null,
        createdAt: t.createdAt,
        updatedAt: t.detail.updatedAt,
      }));
    return { threads };
  }

  async readThread(
    input: Parameters<T3WorkerBackend["readThread"]>[0],
  ): Promise<T3ThreadReadResult> {
    this.calls.push({ method: "readThread", input });
    const thread = this.#up(input.environmentId).threads.get(input.threadId);
    if (!thread) throw new Error(`no thread ${input.threadId}`);
    return {
      thread: structuredClone(thread.detail),
      recentRuns: structuredClone(thread.runs),
      items: structuredClone([...thread.items].reverse().slice(0, input.limit ?? 100)),
    };
  }

  async launchWorker(input: T3LaunchInput): Promise<T3LaunchResult> {
    this.calls.push({ method: "launchWorker", input });
    const env = this.#up(input.environmentId);
    if (!env.projects.some((p) => p.id === input.projectId))
      throw new Error(`no project ${input.projectId}`);
    const threadId = this.addThread(
      input.environmentId ?? null,
      input.projectId,
      input.title,
      "idle",
    );
    const thread = this.#thread(threadId);
    if (input.modelSelection) {
      thread.detail.providerInstanceId = input.modelSelection.instanceId;
      thread.detail.model = input.modelSelection.model;
    }
    const runId = this.#startRun(thread, input.message);
    return {
      threadId,
      ...(thread.detail.link === undefined ? {} : { link: thread.detail.link }),
      projectId: input.projectId,
      runId,
      status: "running",
    };
  }

  async sendToWorker(input: T3SendInput): Promise<T3SendResult> {
    this.calls.push({ method: "sendToWorker", input });
    this.#up(input.environmentId);
    const thread = this.#thread(input.threadId);
    if (thread.detail.activeRunId) {
      this.#item(thread, "user_message", "completed", input.message);
      return {
        threadId: input.threadId,
        runId: thread.detail.activeRunId,
        status: "running",
        delivery: "steered",
      };
    }
    const runId = this.#startRun(thread, input.message);
    return { threadId: input.threadId, runId, status: "running", delivery: "started" };
  }

  async stopWorker(input: T3StopInput): Promise<T3StopResult> {
    this.calls.push({ method: "stopWorker", input });
    this.#up(input.environmentId);
    const thread = this.#thread(input.threadId);
    if (!thread.detail.activeRunId)
      return { threadId: input.threadId, runId: null, status: "no_active_run" };
    const runId = thread.detail.activeRunId;
    this.#finishRun(thread, "interrupted");
    return { threadId: input.threadId, runId, status: "interrupt_requested" };
  }

  async readLoad(environmentId: string | null) {
    return this.#env(environmentId).load;
  }
}
