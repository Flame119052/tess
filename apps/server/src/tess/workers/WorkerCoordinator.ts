// oxlint-disable effecttsgo/extends-native-error, effecttsgo/node-builtin-import -- The standalone coordinator exposes Node errors across its promise API.
import * as NodeCrypto from "node:crypto";

import { formatTessDelegationPrompt } from "../TessDelegationPrompt.ts";

import { matchRepo, toMatchableProject } from "./RepoMatcher.ts";
import type {
  MatchableProject,
  RepoCandidate,
  RepoMatch,
  RepoProfile,
  ScreenContext,
} from "./RepoMatcher.ts";
import type {
  T3LaunchInput,
  T3LaunchResult,
  T3ModelSelection,
  T3Project,
  T3RunStatus,
  T3SendInput,
  T3SendResult,
  T3StopInput,
  T3StopResult,
  T3ThreadListItem,
  T3ThreadReadResult,
  T3ThreadStatus,
} from "./T3Contracts.ts";

/**
 * The T3 server operations Tess drives. Each method is one orchestrator MCP tool:
 * t3_project_list, t3_thread_list, t3_thread_read, t3_thread_launch, t3_thread_send and
 * t3_thread_interrupt with `stop: true`. `environmentId` is omitted for this machine.
 */
export interface T3WorkerBackend {
  listProjects(input: { environmentId?: string }): Promise<{ projects: T3Project[] }>;
  listThreads(input: {
    environmentId?: string;
    allProjects: true;
    statuses?: T3ThreadStatus[];
    includeSubagents?: boolean;
    limit?: number;
  }): Promise<{ threads: T3ThreadListItem[] }>;
  readThread(input: {
    environmentId?: string;
    threadId: string;
    view: "activity";
    limit?: number;
    maxCharsPerItem?: number;
  }): Promise<T3ThreadReadResult>;
  launchWorker(input: T3LaunchInput): Promise<T3LaunchResult>;
  sendToWorker(input: T3SendInput): Promise<T3SendResult>;
  stopWorker(input: T3StopInput): Promise<T3StopResult>;
  /** Optional: 1-minute load average for placement. Mac: `sysctl -n vm.loadavg`; Dell: /proc/loadavg. */
  readLoad?(environmentId: string | null): Promise<MachineLoad | null>;
}

export type MachineLoad = { loadAvg1: number; memAvailableFraction?: number };

export type EnvironmentConfig = {
  environmentId: string | null;
  label: string;
  spokenName: string;
  cores: number;
  /** T3's own `worktree` launch strategy works here. It fails on the Dell today (kstack docs/roles.md). */
  worktreeStrategy: boolean;
};

const KRISHAY_ENVIRONMENTS: EnvironmentConfig[] = [
  { environmentId: null, label: "imac", spokenName: "the iMac", cores: 10, worktreeStrategy: true },
  {
    environmentId: "b9495a63-da72-4d7a-a471-69a32927a20c",
    label: "omarchy",
    spokenName: "the Dell",
    cores: 8,
    worktreeStrategy: false,
  },
];

export type WorkerPhase =
  | "idle"
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "needs_input"
  | "completed"
  | "failed"
  | "stopped";

export type FileChange = { file: string; additions: number | null; deletions: number | null };

export type WorkerSnapshot = {
  phase: WorkerPhase;
  summary: string | null;
  blocker: string | null;
  filesChanged: FileChange[];
};

export type WorkerRecord = WorkerSnapshot & {
  handle: string;
  environmentId: string | null;
  machine: string;
  threadId: string;
  projectId: string;
  repoKey: string | null;
  spokenProject: string;
  title: string;
  task: string | null;
  origin: "tess" | "observed";
  link: string | null;
  startedAt: number;
  updatedAt: number;
};

export type WorkerTransition = { worker: WorkerRecord; from: WorkerPhase | null; to: WorkerPhase };

/** A failure Tess can say aloud as is. */
export class WorkerError extends Error {
  override name = "WorkerError";
}

const ACTIVE_STATUSES: T3ThreadStatus[] = ["preparing", "queued", "starting", "running", "waiting"];
const OPEN_REQUEST = new Set(["pending", "waiting", "running"]);
const TERMINAL: ReadonlySet<WorkerPhase> = new Set(["completed", "failed", "stopped"]);
const OBSERVED_RETENTION_MS = 6 * 3_600_000;

function phaseOfRunStatus(status: T3RunStatus | null): WorkerPhase {
  switch (status) {
    case null:
      return "idle";
    case "preparing":
    case "queued":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "stopped";
  }
}

function firstLine(text: string | null): string | null {
  const line = text
    ?.split("\n")
    .find((part) => part.trim().length > 0)
    ?.trim();
  return line && line.length > 0 ? line : null;
}

function questionText(text: string | null): string | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Array<{ question?: string }>;
    if (Array.isArray(parsed) && typeof parsed[0]?.question === "string") return parsed[0].question;
  } catch {}
  return firstLine(text);
}

/** Reads one `t3_thread_read` activity page into the phase Tess reasons about. */
function deriveSnapshot(read: T3ThreadReadResult): WorkerSnapshot {
  const { thread, recentRuns } = read;
  const selectedRunId = thread.activeRunId ?? thread.latestRunId ?? recentRuns[0]?.runId ?? null;
  const selectedRun = recentRuns.find((run) => run.runId === selectedRunId);
  const runId = selectedRun?.foldedIntoRunId ?? selectedRunId;
  const ordered = [...read.items].sort((a, b) => b.position - a.position);
  const runItems = runId ? ordered.filter((item) => item.runId === runId) : ordered;
  const newest = (type: string, openOnly = false) =>
    runItems.find((item) => item.type === type && (!openOnly || OPEN_REQUEST.has(item.status)));

  let runStatus =
    thread.status === "idle" ? ((selectedRun ?? recentRuns[0])?.status ?? null) : thread.status;
  if (selectedRun?.status === "folded") {
    runStatus = recentRuns.find((run) => run.runId === runId)?.status ?? null;
  }
  let phase = phaseOfRunStatus(runStatus === "folded" ? null : runStatus);
  let blocker: string | null = null;

  if (phase === "running" || phase === "starting") {
    const approval = newest("approval_request", true);
    const question = newest("user_input_request", true);
    if (approval) {
      phase = "waiting_for_approval";
      blocker = firstLine(approval.text) ?? approval.title;
    } else if (question || (runStatus === "waiting" && thread.pendingRequestCount > 0)) {
      phase = "needs_input";
      blocker = questionText(question?.text ?? null) ?? question?.title ?? null;
    }
  }
  const reply = newest("assistant_message");
  if (phase === "failed")
    blocker = firstLine(newest("error")?.text ?? null) ?? firstLine(reply?.text ?? null);

  const files = new Map<string, FileChange>();
  for (const item of runItems.filter((entry) => entry.type === "file_change")) {
    const [file, counts] = (item.text ?? item.title ?? "").split("\n");
    if (!file || files.has(file)) continue;
    const numbers = counts?.match(/^\+(\d+) -(\d+)$/);
    files.set(file, {
      file,
      additions: numbers ? Number(numbers[1]) : null,
      deletions: numbers ? Number(numbers[2]) : null,
    });
  }

  return {
    phase,
    summary: reply?.text?.trim() || null,
    blocker,
    filesChanged: [...files.values()],
  };
}

function truncateWords(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : max).trimEnd()}…`;
}

export function composeBrief(input: {
  task: string;
  project: MatchableProject;
  ownerRequest?: string | undefined;
  screen?: ScreenContext | undefined;
}): string {
  const { task, project, ownerRequest, screen } = input;
  const lines = [`Task: ${task.trim()}`];
  const seen = [
    screen?.appName && `- App: ${screen.appName}`,
    screen?.windowTitle && `- Window: ${screen.windowTitle}`,
    screen?.url && `- URL: ${screen.url}`,
    screen?.path && `- Path: ${screen.path}`,
    screen?.selectedText && `- Selected text:\n${screen.selectedText.trim().slice(0, 4000)}`,
  ].filter((line): line is string => typeof line === "string");
  if (seen.length > 0) lines.push("", "On his screen when he asked:", ...seen);
  lines.push(
    "",
    `Work in ${project.spokenName} (${project.workspaceRoot}). Reproduce the problem before you fix it, run this repo's own checks, and do not push or open a pull request unless asked.`,
    "When you finish, end your reply with two plain-language sentences: what changed, and how you checked it. Tess reads them aloud.",
  );
  return formatTessDelegationPrompt(lines.join("\n"), ownerRequest);
}

function placementHint(request: string | undefined): string | null {
  if (!request) return null;
  if (/\b(?:on|in|use|using)\s+(?:the\s+)?(?:dell|omarchy)\b/i.test(request)) return "omarchy";
  if (/\b(?:on|in|use|using)\s+(?:the\s+|my\s+)?i?mac\b/i.test(request)) return "imac";
  return null;
}

function envTarget(environmentId: string | null): { environmentId?: string } {
  return environmentId === null ? {} : { environmentId };
}

export type LaunchOptions = {
  project: MatchableProject;
  task: string;
  ownerRequest?: string;
  screen?: ScreenContext;
  title?: string;
  modelSelection?: T3ModelSelection;
  workspace?: "root" | "worktree";
  baseRef?: string;
};

export type CoordinatorOptions = {
  backend: T3WorkerBackend;
  environments?: EnvironmentConfig[];
  profiles?: Record<string, RepoProfile>;
  now?: () => number;
};

/** Tracks the coding threads Tess started or saw running, across the iMac and the Dell. */
export class WorkerCoordinator {
  #backend: T3WorkerBackend;
  #environments: EnvironmentConfig[];
  #profiles: Record<string, RepoProfile> | undefined;
  #now: () => number;
  #projects = new Map<string, MatchableProject>();
  #unreachable = new Set<string>();
  #workers = new Map<string, WorkerRecord>();
  #listeners = new Set<(transition: WorkerTransition) => void>();
  #nextHandle = 1;
  #refreshing: Promise<WorkerTransition[]> | null = null;

  constructor(options: CoordinatorOptions) {
    this.#backend = options.backend;
    this.#environments = options.environments ?? KRISHAY_ENVIRONMENTS;
    this.#profiles = options.profiles;
    this.#now = options.now ?? Date.now;
  }

  /** Linked machines can appear or expire while Tess runs; the service replaces the fleet here. */
  updateEnvironments(environments: EnvironmentConfig[]): void {
    this.#environments = environments;
  }

  environment(environmentId: string | null): EnvironmentConfig {
    return (
      this.#environments.find((env) => env.environmentId === environmentId) ?? {
        environmentId,
        label: environmentId ?? "local",
        spokenName: "another machine",
        cores: 4,
        worktreeStrategy: true,
      }
    );
  }

  unreachableMachines(): string[] {
    return this.#environments
      .filter((env) => this.#unreachable.has(env.label))
      .map((env) => env.spokenName);
  }

  async projects(): Promise<MatchableProject[]> {
    const results = await Promise.allSettled(
      this.#environments.map((env) => this.#backend.listProjects(envTarget(env.environmentId))),
    );
    results.forEach((result, index) => {
      const env = this.#environments[index]!;
      if (result.status === "rejected") {
        this.#unreachable.add(env.label);
        return;
      }
      this.#unreachable.delete(env.label);
      for (const [key, project] of this.#projects)
        if (project.environmentId === env.environmentId) this.#projects.delete(key);
      for (const project of result.value.projects) {
        if (project.deletedAt || project.archivedAt) continue;
        const matchable = toMatchableProject(env.environmentId, project, this.#profiles);
        this.#projects.set(matchable.key, matchable);
      }
    });
    return [...this.#projects.values()].filter(
      (project) => !this.#unreachable.has(this.environment(project.environmentId).label),
    );
  }

  async pickRepo(request: string, screen?: ScreenContext): Promise<RepoMatch> {
    const projects = await this.projects();
    const recent = [...this.#workers.values()]
      .filter((worker) => worker.repoKey !== null)
      .map((worker) => ({ repoKey: worker.repoKey!, updatedAt: worker.updatedAt }));
    return matchRepo(projects, { request, screen, recent, now: this.#now() });
  }

  /** Picks the machine: a spoken "on the Dell" wins, else the one with more free cores, else the iMac. */
  async choosePlacement(candidate: RepoCandidate, request?: string): Promise<MatchableProject> {
    const reachable = candidate.projects.filter(
      (project) => !this.#unreachable.has(this.environment(project.environmentId).label),
    );
    const hint = placementHint(request);
    if (hint) {
      const hinted = reachable.find(
        (project) => this.environment(project.environmentId).label === hint,
      );
      if (hinted) return hinted;
      const env = this.#environments.find((e) => e.label === hint);
      throw new WorkerError(
        `${candidate.spokenName} isn't available on ${env?.spokenName ?? "that machine"} right now.`,
      );
    }
    if (reachable.length === 0)
      throw new WorkerError(`I can't reach a machine with ${candidate.spokenName} right now.`);
    if (reachable.length === 1 || !this.#backend.readLoad) return this.#homeFirst(reachable)[0]!;

    const scored = await Promise.all(
      reachable.map(async (project) => {
        const env = this.environment(project.environmentId);
        const load = await this.#backend.readLoad!(project.environmentId).catch(() => null);
        if (!load) return { project, free: null };
        const memoryPenalty = (load.memAvailableFraction ?? 1) < 0.15 ? 0.25 : 1;
        return { project, free: (env.cores - load.loadAvg1) * memoryPenalty };
      }),
    );
    const home = scored.find((entry) => entry.project.environmentId === null);
    if (scored.some((entry) => entry.free === null)) return (home ?? scored[0]!).project;
    const best = scored.reduce((a, b) => (b.free! > a.free! ? b : a));
    return home && best.free! - home.free! < 1 ? home.project : best.project;
  }

  #homeFirst(projects: MatchableProject[]): MatchableProject[] {
    return [...projects].sort(
      (a, b) => Number(a.environmentId !== null) - Number(b.environmentId !== null),
    );
  }

  async launch(options: LaunchOptions): Promise<WorkerRecord> {
    const { project } = options;
    const env = this.environment(project.environmentId);
    if (options.workspace === "worktree" && !env.worktreeStrategy) {
      throw new WorkerError(
        `T3 can't make a separate checkout on ${env.spokenName} yet, so I'd have to work in the main ${project.spokenName} folder. Should I do that?`,
      );
    }
    const title = options.title ?? `Tess: ${truncateWords(options.task, 60)}`;
    const result = await this.#backend.launchWorker({
      ...envTarget(project.environmentId),
      projectId: project.projectId,
      title,
      message: composeBrief(options),
      ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
      ...(options.workspace === "worktree"
        ? {
            workspaceStrategy: {
              type: "worktree" as const,
              baseRef: options.baseRef ?? "origin/main",
              startFromOrigin: true,
            },
          }
        : {}),
      clientRequestId: NodeCrypto.randomUUID(),
    });
    const now = this.#now();
    const record: WorkerRecord = {
      handle: `w${this.#nextHandle++}`,
      environmentId: project.environmentId,
      machine: env.spokenName,
      threadId: result.threadId,
      projectId: result.projectId,
      repoKey: project.repoKey,
      spokenProject: project.spokenName,
      title,
      task: options.task,
      origin: "tess",
      link: result.link ?? null,
      phase: result.status === null ? "starting" : phaseOfRunStatus(result.status),
      summary: null,
      blocker: null,
      filesChanged: [],
      startedAt: now,
      updatedAt: now,
    };
    this.#workers.set(this.#key(record.environmentId, record.threadId), record);
    this.#emit({ worker: record, from: null, to: record.phase });
    return record;
  }

  list(): WorkerRecord[] {
    return [...this.#workers.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Finds a worker by handle, thread id, or the project's spoken name. */
  resolve(ref: string): WorkerRecord {
    const wanted = ref.trim().toLowerCase();
    const workers = this.list();
    const exact = workers.find((w) => w.handle === wanted || w.threadId.toLowerCase() === wanted);
    if (exact) return exact;
    const byProject = workers.filter(
      (w) => w.spokenProject.toLowerCase() === wanted || w.repoKey?.endsWith(`/${wanted}`),
    );
    const live = byProject.filter((w) => !TERMINAL.has(w.phase));
    const pick = live.length === 1 ? live[0] : byProject.length === 1 ? byProject[0] : undefined;
    if (pick) return pick;
    throw new WorkerError(
      byProject.length > 1
        ? `There are ${byProject.length} ${byProject[0]!.spokenProject} workers. Which one do you mean?`
        : "I don't know which worker you mean.",
    );
  }

  async message(
    ref: string,
    text: string,
    mode: T3SendInput["mode"] = "auto",
  ): Promise<{ worker: WorkerRecord; result: T3SendResult }> {
    const worker = this.resolve(ref);
    const result = await this.#backend.sendToWorker({
      ...envTarget(worker.environmentId),
      threadId: worker.threadId,
      message: text,
      mode,
      clientRequestId: NodeCrypto.randomUUID(),
    });
    this.#apply(worker, {
      phase: "running",
      summary: worker.summary,
      blocker: null,
      filesChanged: worker.filesChanged,
    });
    return { worker, result };
  }

  async stop(
    ref: string,
    reason?: string,
  ): Promise<{ worker: WorkerRecord; result: T3StopResult }> {
    const worker = this.resolve(ref);
    const result = await this.#backend.stopWorker({
      ...envTarget(worker.environmentId),
      threadId: worker.threadId,
      stop: true,
      ...(reason ? { reason } : {}),
      clientRequestId: NodeCrypto.randomUUID(),
    });
    this.#apply(worker, { ...worker, phase: "stopped", blocker: null });
    return { worker, result };
  }

  async read(ref: string): Promise<WorkerRecord> {
    const worker = this.resolve(ref);
    await this.#readOne(worker);
    return worker;
  }

  /** One poll: find running threads Tess didn't start, then re-read every live worker. */
  refresh(): Promise<WorkerTransition[]> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #refresh(): Promise<WorkerTransition[]> {
    const transitions: WorkerTransition[] = [];
    const collect = (transition: WorkerTransition) => transitions.push(transition);
    this.#listeners.add(collect);
    try {
      if (this.#projects.size === 0 || this.#unreachable.size > 0) await this.projects();
      await this.#discover();
      const live = this.list().filter((worker) => !TERMINAL.has(worker.phase));
      await Promise.allSettled(live.map((worker) => this.#readOne(worker)));
      const cutoff = this.#now() - OBSERVED_RETENTION_MS;
      for (const [key, worker] of this.#workers) {
        if (worker.origin === "observed" && TERMINAL.has(worker.phase) && worker.updatedAt < cutoff)
          this.#workers.delete(key);
      }
    } finally {
      this.#listeners.delete(collect);
    }
    return transitions;
  }

  async #discover(): Promise<void> {
    const reachable = this.#environments.filter((env) => !this.#unreachable.has(env.label));
    const listed = await Promise.allSettled(
      reachable.map((env) =>
        this.#backend.listThreads({
          ...envTarget(env.environmentId),
          allProjects: true,
          statuses: ACTIVE_STATUSES,
          includeSubagents: false,
          limit: 50,
        }),
      ),
    );
    listed.forEach((result, index) => {
      if (result.status === "rejected") return;
      const env = reachable[index]!;
      for (const thread of result.value.threads) {
        if (
          thread.parentThreadId !== null ||
          this.#workers.has(this.#key(env.environmentId, thread.threadId))
        )
          continue;
        const project = this.#projects.get(`${env.environmentId ?? "local"}:${thread.projectId}`);
        const now = this.#now();
        this.#workers.set(this.#key(env.environmentId, thread.threadId), {
          handle: `w${this.#nextHandle++}`,
          environmentId: env.environmentId,
          machine: env.spokenName,
          threadId: thread.threadId,
          projectId: thread.projectId,
          repoKey: project?.repoKey ?? null,
          spokenProject: project?.spokenName ?? "another project",
          title: thread.title,
          task: null,
          origin: "observed",
          link: thread.link ?? null,
          phase: thread.status === "idle" ? "idle" : phaseOfRunStatus(thread.status),
          summary: null,
          blocker: null,
          filesChanged: [],
          startedAt: Date.parse(thread.createdAt) || now,
          updatedAt: Date.parse(thread.updatedAt) || now,
        });
      }
    });
  }

  async #readOne(worker: WorkerRecord): Promise<void> {
    const read = await this.#backend.readThread({
      ...envTarget(worker.environmentId),
      threadId: worker.threadId,
      view: "activity",
      limit: 100,
      maxCharsPerItem: 4000,
    });
    if (read.thread.link) worker.link = read.thread.link;
    this.#apply(worker, deriveSnapshot(read));
  }

  #apply(worker: WorkerRecord, snapshot: WorkerSnapshot): void {
    const from = worker.phase;
    const changed = from !== snapshot.phase || worker.blocker !== snapshot.blocker;
    Object.assign(worker, snapshot);
    if (!changed) return;
    worker.updatedAt = this.#now();
    this.#emit({ worker, from, to: snapshot.phase });
  }

  #key(environmentId: string | null, threadId: string): string {
    return `${environmentId ?? "local"}:${threadId}`;
  }

  #emit(transition: WorkerTransition): void {
    for (const listener of this.#listeners) listener(transition);
  }

  onTransition(listener: (transition: WorkerTransition) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
