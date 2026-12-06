import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { describe, subjectOf, toSpeech } from "./workers/ProactiveProgressTracker.ts";
import type { RepoCandidate } from "./workers/RepoMatcher.ts";
import type { T3SendInput } from "./workers/T3Contracts.ts";
import type { WorkerPhase, WorkerRecord } from "./workers/WorkerCoordinator.ts";
import {
  delegationContainsSecret,
  formatTessDelegationPrompt,
  TESS_DELEGATION_SECRET_REFUSAL,
} from "./TessDelegationPrompt.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import { TessWorkerService, toTessWorkerView } from "./TessWorkerService.ts";

type JsonSchema = {
  readonly type: "object";
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required?: ReadonlyArray<string>;
  readonly additionalProperties: false;
};

const schema = (
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  additionalProperties: false,
});

const workerArgument = {
  type: "string",
  description: "Worker handle from workers_list or workers_start (like w1), or the project name.",
} as const;

const objectArg = (args: Readonly<Record<string, unknown>>, key: string) =>
  typeof args[key] === "string" && (args[key] as string).trim().length > 0
    ? ((args[key] as string).trim() as string)
    : undefined;

const requiredArg = (args: Readonly<Record<string, unknown>>, key: string) => {
  const value = objectArg(args, key);
  if (value === undefined) throw new Error(`${key} is required.`);
  return value;
};

const boolArg = (args: Readonly<Record<string, unknown>>, key: string) => args[key] === true;

const modeArg = (args: Readonly<Record<string, unknown>>): T3SendInput["mode"] => {
  const value = objectArg(args, "mode");
  return value === "queue" || value === "steer" || value === "restart" || value === "auto"
    ? value
    : undefined;
};

const machineArg = (args: Readonly<Record<string, unknown>>) => {
  const value = objectArg(args, "machine");
  return value === "dell" ? "dell" : value === "imac" ? "imac" : undefined;
};

const nameOf = (worker: WorkerRecord) =>
  worker.environmentId === null
    ? worker.spokenProject
    : `${worker.spokenProject} on ${worker.machine}`;

const listNames = (names: ReadonlyArray<string>) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const workerData = (worker: WorkerRecord) => ({
  ...toTessWorkerView(worker),
  summary: worker.summary === null ? null : toSpeech(worker.summary).slice(0, 600),
  blocker: worker.blocker === null ? null : toSpeech(worker.blocker),
});

const candidateData = (candidate: RepoCandidate) => ({
  repo: candidate.spokenName,
  confidence: candidate.confidence,
  evidence: candidate.evidence.map((entry) => entry.detail),
  machines: candidate.projects.map((project) =>
    project.environmentId === null ? "imac" : project.environmentId,
  ),
});

const groups: ReadonlyArray<{
  readonly phases: ReadonlyArray<WorkerPhase>;
  readonly one: string;
  readonly many: string;
}> = [
  {
    phases: ["waiting_for_approval", "needs_input"],
    one: "is waiting on you",
    many: "are waiting on you",
  },
  { phases: ["failed"], one: "hit a problem", many: "hit problems" },
  { phases: ["starting", "running"], one: "is working", many: "are working" },
  { phases: ["completed"], one: "is done", many: "are done" },
];

const fleetSentence = (
  workers: ReadonlyArray<{
    readonly environmentId: string | null;
    readonly machine: string;
    readonly project: string;
    readonly phase: WorkerPhase;
  }>,
) => {
  const parts = groups.flatMap(({ phases, one, many }) => {
    const names = workers
      .filter((worker) => phases.includes(worker.phase))
      .map((worker) =>
        worker.environmentId === null ? worker.project : `${worker.project} on ${worker.machine}`,
      );
    return names.length === 0 ? [] : [`${listNames(names)} ${names.length === 1 ? one : many}`];
  });
  return parts.length === 0 ? "No coding agents are running." : `${parts.join("; ")}.`;
};

const respond = (data: unknown) => ({ output: JSON.stringify(data) });

const failSpeech = (toolName: string, error: unknown, say: string) =>
  Effect.succeed({
    output: JSON.stringify({
      ok: false,
      say,
      error: error instanceof Error ? error.message : say,
    }),
    isError: true,
  });

const execute = <A, E>(
  toolName: string,
  effect: Effect.Effect<A, E>,
  encode: (value: A) => Record<string, unknown>,
) =>
  effect.pipe(
    Effect.map((value) => respond(encode(value))),
    Effect.catch((error) =>
      failSpeech(toolName, error, error instanceof Error ? error.message : "I couldn't do that."),
    ),
  );

export const makeTessWorkerTools = (
  workers: TessWorkerService["Service"],
): ReadonlyArray<TessToolRegistry.TessToolDefinition> => [
  {
    name: "workers_list",
    description:
      "List coding agents on the linked machines: ones Tess started and other running T3 threads. Use before reading, messaging, or stopping one.",
    parameters: schema({
      scope: {
        type: "string",
        enum: ["active", "all"],
        description:
          "active (default): working or waiting. all: also finished, failed, and stopped.",
      },
    }),
    riskLevel: "read",
    execute: (args) =>
      execute(
        "workers_list",
        Effect.gen(function* () {
          yield* workers.refresh;
          const state = yield* workers.state;
          const scope = objectArg(args, "scope") ?? "active";
          const active =
            scope === "all"
              ? state.workers
              : state.workers.filter(
                  (worker) => !["completed", "failed", "stopped", "idle"].includes(worker.phase),
                );
          const away =
            state.unreachableMachines.length === 0
              ? ""
              : ` I can't reach ${listNames(state.unreachableMachines)} right now.`;
          return {
            workers: active,
            say: `${fleetSentence(active)}${away}`,
          };
        }),
        ({ workers: listed, say }) => ({
          ok: true,
          say,
          data: { workers: listed },
        }),
      ),
  },
  {
    name: "workers_read",
    description:
      "Read one coding agent's status, last reply, changed files, and what it is waiting on.",
    parameters: schema({ worker: workerArgument }, ["worker"]),
    riskLevel: "read",
    execute: (args) =>
      execute(
        "workers_read",
        Effect.gen(function* () {
          const worker = yield* workers.readWorker(requiredArg(args, "worker"));
          let say = describe(worker);
          if (worker.phase === "running" || worker.phase === "starting") {
            const count = worker.filesChanged.length;
            say = `${subjectOf(worker)} is still working.${
              count > 0
                ? ` It has changed ${count === 1 ? "one file" : `${count} files`} so far.`
                : ""
            }`;
          }
          return { worker, say };
        }),
        ({ worker, say }) => ({ ok: true, say, data: workerData(worker) }),
      ),
  },
  {
    name: "workers_pick_repo",
    description:
      "Match the request to one T3 project. If clarification is needed, ask the returned question and do not start a worker.",
    parameters: schema({ request: { type: "string", description: "The user's words, as said." } }, [
      "request",
    ]),
    riskLevel: "read",
    execute: (args) =>
      execute("workers_pick_repo", workers.pickRepo(requiredArg(args, "request")), (match) => ({
        ok: !match.needsClarification,
        say: match.needsClarification
          ? (match.question ?? "Which project do you mean?")
          : `That's ${match.best?.spokenName}.`,
        ...(match.needsClarification ? { needsClarification: true } : {}),
        data: { candidates: match.candidates.slice(0, 3).map(candidateData) },
      })),
  },
  {
    name: "workers_start",
    description:
      "Start a coding agent in the matched T3 project. Write task as a clear brief: the problem, where it appears, and what done looks like.",
    parameters: schema(
      {
        task: { type: "string", description: "Brief for the coding agent." },
        repo: { type: "string", description: "Project name, when the user named one." },
        machine: {
          type: "string",
          enum: ["imac", "dell"],
          description: "Only when the user named the machine.",
        },
        provider: {
          type: "string",
          description: "Provider instance id, with model. Omit for the project default.",
        },
        model: { type: "string", description: "Model id, with provider." },
        worktree: {
          type: "boolean",
          description: "Work in a separate checkout instead of the main folder.",
        },
        baseRef: {
          type: "string",
          description: "Base for the separate checkout. Default origin/main.",
        },
      },
      ["task"],
    ),
    riskLevel: "reversible",
    passOwnerRequest: true,
    execute: (args, context) => {
      const task = requiredArg(args, "task");
      const ownerRequest = context.ownerRequest;
      if (delegationContainsSecret(task, ownerRequest)) {
        return failSpeech("workers_start", undefined, TESS_DELEGATION_SECRET_REFUSAL);
      }
      return execute(
        "workers_start",
        workers.startWorker({
          task,
          ...(ownerRequest === undefined ? {} : { ownerRequest }),
          ...(objectArg(args, "repo") === undefined ? {} : { repo: objectArg(args, "repo") }),
          ...(machineArg(args) === undefined ? {} : { machine: machineArg(args) }),
          ...(objectArg(args, "provider") === undefined
            ? {}
            : { provider: objectArg(args, "provider") }),
          ...(objectArg(args, "model") === undefined ? {} : { model: objectArg(args, "model") }),
          ...(args.worktree === undefined ? {} : { worktree: boolArg(args, "worktree") }),
          ...(objectArg(args, "baseRef") === undefined
            ? {}
            : { baseRef: objectArg(args, "baseRef") }),
        }),
        (result) =>
          result.type === "clarification"
            ? {
                ok: false,
                say: result.question,
                needsClarification: true,
                data: { candidates: result.candidates.slice(0, 3).map(candidateData) },
              }
            : {
                ok: true,
                say: `I started a coding agent in ${result.worker.spokenProject}${
                  result.worker.environmentId === null ? "" : ` on ${result.worker.machine}`
                }. I'll tell you when it's done.`,
                data: { ...workerData(result.worker), evidence: result.evidence },
              },
      );
    },
  },
  {
    name: "workers_message",
    description:
      "Send a coding agent a follow-up. auto steers a running agent or starts a new turn on an idle one.",
    parameters: schema(
      {
        worker: workerArgument,
        message: { type: "string", description: "The instruction, written for the agent." },
        mode: {
          type: "string",
          enum: ["auto", "queue", "steer", "restart"],
          description: "Default auto.",
        },
      },
      ["worker", "message"],
    ),
    riskLevel: "reversible",
    passOwnerRequest: true,
    execute: (args, context) => {
      const message = requiredArg(args, "message");
      const ownerRequest = context.ownerRequest;
      if (delegationContainsSecret(message, ownerRequest)) {
        return failSpeech("workers_message", undefined, TESS_DELEGATION_SECRET_REFUSAL);
      }
      return execute(
        "workers_message",
        workers.messageWorker(
          requiredArg(args, "worker"),
          formatTessDelegationPrompt(message, ownerRequest),
          modeArg(args),
        ),
        ({ worker, result }) => ({
          ok: true,
          say: `${result.delivery === "queued" ? "I queued that for" : "I sent that to"} the ${nameOf(worker)} agent.`,
          data: { ...workerData(worker), delivery: result.delivery },
        }),
      );
    },
  },
  {
    name: "workers_stop",
    description:
      "Stop a coding agent, like its Stop button. A worker Tess did not start also needs confirm true after the user says yes.",
    parameters: schema(
      {
        worker: workerArgument,
        confirm: {
          type: "boolean",
          description: "The user confirmed stopping an agent Tess did not start.",
        },
        reason: { type: "string", description: "Why, in a few words." },
      },
      ["worker"],
    ),
    riskLevel: "destructive",
    describeConfirmation: (args) =>
      `Allow Tess to stop worker ${typeof args.worker === "string" ? args.worker : "you selected"}?`,
    execute: (args) =>
      execute(
        "workers_stop",
        Effect.gen(function* () {
          const target = yield* workers.resolveWorker(requiredArg(args, "worker"));
          if (target.origin !== "tess" && args.confirm !== true) {
            return { confirmation: { worker: target } } as const;
          }
          const stopped = yield* workers.stopWorker(target.handle, objectArg(args, "reason"));
          return { stopped } as const;
        }),
        (result) => {
          if ("confirmation" in result) {
            return {
              ok: false,
              say: `I didn't start the ${nameOf(result.confirmation.worker)} agent. Should I stop it anyway?`,
              needsConfirmation: true,
              data: workerData(result.confirmation.worker),
            };
          }
          const { worker, result: stop } = result.stopped;
          return {
            ok: true,
            say:
              stop.status === "no_active_run"
                ? `The ${nameOf(worker)} agent wasn't running.`
                : `I stopped the ${nameOf(worker)} agent.`,
            data: { ...workerData(worker), status: stop.status },
          };
        },
      ),
  },
];

export const layerTessWorkerToolRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* TessToolRegistry.TessToolRegistry;
    const workers = yield* TessWorkerService;
    for (const tool of makeTessWorkerTools(workers)) {
      yield* registry.register(tool);
    }
  }),
);
