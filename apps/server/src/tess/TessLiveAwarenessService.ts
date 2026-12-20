import {
  type ApplicationStoredEvent,
  type TessEntityLiveState,
  type TessLiveActivityActionResponse,
  type TessLiveActivityEvent,
  type TessLiveActivityItem,
  type TessLiveActivityKind,
  type TessLiveActivityState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";

export class TessLiveAwarenessError extends Schema.TaggedError<TessLiveAwarenessError>()(
  "TessLiveAwarenessError",
  {
    code: Schema.Literals(["activity_not_found", "stream_failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface LiveState {
  readonly enabled: boolean;
  readonly focusedThreadId: string | null;
  readonly focusedProjectId: string | null;
  readonly threads: ReadonlyMap<string, { readonly title: string; readonly projectId: string }>;
  readonly projects: ReadonlyMap<string, string>;
  readonly running: ReadonlyMap<string, { readonly threadId: string; readonly label: string }>;
  readonly items: ReadonlyArray<TessLiveActivityItem>;
}

const emptyState: LiveState = {
  enabled: true,
  focusedThreadId: null,
  focusedProjectId: null,
  threads: new Map(),
  projects: new Map(),
  running: new Map(),
  items: [],
};

const maxItems = 50;
const isoNow = Effect.map(DateTime.now, DateTime.formatIso);
const eventIso = (value: string | DateTime.Utc) =>
  typeof value === "string" ? value : DateTime.formatIso(value);
const clean = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 140);
const terminalRun = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const terminalAgent = new Set(["completed", "failed", "cancelled", "interrupted"]);

const publicState = (state: LiveState): TessLiveActivityState => ({
  enabled: state.enabled,
  focusedThreadId: state.focusedThreadId,
  focusedProjectId: state.focusedProjectId,
  runningAgents: state.running.size,
  items: state.items,
});

export class TessLiveAwarenessService extends Context.Service<
  TessLiveAwarenessService,
  {
    readonly state: Effect.Effect<TessLiveActivityState>;
    readonly contextSummary: (input?: { readonly limit?: number }) => Effect.Effect<string>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<TessLiveActivityState>;
    readonly dismiss: (
      activityId: string,
    ) => Effect.Effect<TessLiveActivityActionResponse, TessLiveAwarenessError>;
    readonly restore: (
      activityId: string,
    ) => Effect.Effect<TessLiveActivityActionResponse, TessLiveAwarenessError>;
    readonly exportState: Effect.Effect<TessEntityLiveState>;
    readonly importState: (state: TessEntityLiveState) => Effect.Effect<void>;
    readonly ingest: (event: ApplicationStoredEvent) => Effect.Effect<void>;
    readonly events: Stream.Stream<TessLiveActivityEvent>;
  }
>()("t3/tess/TessLiveAwarenessService") {}

const makeState = Effect.gen(function* () {
  const stateRef = yield* Ref.make(emptyState);
  const pubsub = yield* PubSub.unbounded<TessLiveActivityEvent>();

  const publishItem = (
    type: "activity_created" | "activity_dismissed" | "activity_restored",
    item: TessLiveActivityItem,
  ) => PubSub.publish(pubsub, { type, item }).pipe(Effect.ignore);
  const publishState = (state: LiveState) =>
    PubSub.publish(pubsub, { type: "state_changed", state: publicState(state) }).pipe(
      Effect.ignore,
    );

  const appendItem = (
    state: LiveState,
    input: {
      readonly kind: TessLiveActivityKind;
      readonly summary: string;
      readonly threadId: string | null;
      readonly projectId: string | null;
      readonly occurredAt: string;
      readonly sequence: number;
    },
  ): readonly [LiveState, TessLiveActivityItem] => {
    const item: TessLiveActivityItem = {
      id: `live_${input.sequence}_${input.kind}`,
      kind: input.kind,
      summary: clean(input.summary),
      threadId: input.threadId,
      projectId: input.projectId,
      occurredAt: input.occurredAt,
      sequence: input.sequence,
      dismissedAt: null,
    };
    return [{ ...state, items: [item, ...state.items].slice(0, maxItems) }, item] as const;
  };

  const ingest: TessLiveAwarenessService["Service"]["ingest"] = Effect.fn(
    "TessLiveAwarenessService.ingest",
  )(function* (stored) {
    const publications: Effect.Effect<void>[] = [];
    yield* Ref.update(stateRef, (current) => {
      let state = current;
      const threadTitle = (threadId: string | null) =>
        threadId === null ? "a thread" : (state.threads.get(threadId)?.title ?? "a thread");
      const projectForThread = (threadId: string | null) =>
        threadId === null ? null : (state.threads.get(threadId)?.projectId ?? null);
      const add = (input: {
        readonly kind: TessLiveActivityKind;
        readonly summary: string;
        readonly threadId: string | null;
        readonly projectId: string | null;
        readonly occurredAt: string;
        readonly sequence: number;
      }) => {
        const [next, item] = appendItem(state, input);
        state = next;
        publications.push(publishItem("activity_created", item));
      };

      if (!("event" in stored)) {
        if (stored.type === "project.created") {
          const projects = new Map(state.projects);
          projects.set(stored.payload.projectId, stored.payload.title);
          state = { ...state, projects };
        } else if (stored.type === "project.meta-updated") {
          const projects = new Map(state.projects);
          if (stored.payload.title !== undefined)
            projects.set(stored.payload.projectId, stored.payload.title);
          state = { ...state, projects };
        }
        return state;
      }

      const event = stored.event;
      const occurredAt = eventIso(event.occurredAt);
      if (
        "payload" in event &&
        event.type.startsWith("thread.") &&
        typeof event.payload === "object" &&
        event.payload !== null &&
        "projectId" in event.payload &&
        "title" in event.payload
      ) {
        const threads = new Map(state.threads);
        threads.set(event.threadId, {
          title: String(event.payload.title),
          projectId: String(event.payload.projectId),
        });
        state = { ...state, threads };
      }

      switch (event.type) {
        case "thread.visit-recorded": {
          const projectId = projectForThread(event.threadId);
          state = { ...state, focusedThreadId: event.threadId, focusedProjectId: projectId };
          add({
            kind: "thread_focus",
            summary: `Krish is looking at ${threadTitle(event.threadId)}.`,
            threadId: event.threadId,
            projectId,
            occurredAt,
            sequence: stored.sequence,
          });
          break;
        }
        case "thread.metadata-updated":
        case "thread.created": {
          add({
            kind: "thread_updated",
            summary: `${threadTitle(event.threadId)} was updated.`,
            threadId: event.threadId,
            projectId: projectForThread(event.threadId),
            occurredAt,
            sequence: stored.sequence,
          });
          break;
        }
        case "run.created":
        case "run.updated": {
          const run = event.payload;
          const running = new Map(state.running);
          const key = `run:${run.id}`;
          if (terminalRun.has(run.status)) {
            running.delete(key);
            add({
              kind: "agent_finished",
              summary: `The agent in ${threadTitle(event.threadId)} ${run.status}.`,
              threadId: event.threadId,
              projectId: projectForThread(event.threadId),
              occurredAt,
              sequence: stored.sequence,
            });
          } else {
            running.set(key, { threadId: event.threadId, label: "agent" });
            if (event.type === "run.created" || run.status === "running") {
              add({
                kind: "agent_started",
                summary: `An agent is ${run.status} in ${threadTitle(event.threadId)}.`,
                threadId: event.threadId,
                projectId: projectForThread(event.threadId),
                occurredAt,
                sequence: stored.sequence,
              });
            }
          }
          state = { ...state, running };
          break;
        }
        case "provider-turn.updated": {
          if (event.payload.status === "completed" || event.payload.status === "failed") {
            add({
              kind: event.payload.status === "completed" ? "turn_completed" : "turn_failed",
              summary: `A turn ${event.payload.status} in ${threadTitle(event.threadId)}.`,
              threadId: event.threadId,
              projectId: projectForThread(event.threadId),
              occurredAt,
              sequence: stored.sequence,
            });
          }
          break;
        }
        case "subagent.updated": {
          const agent = event.payload;
          const running = new Map(state.running);
          const key = `subagent:${agent.id}`;
          if (terminalAgent.has(agent.status)) {
            running.delete(key);
            add({
              kind: "agent_finished",
              summary: `A delegated agent ${agent.status} in ${threadTitle(event.threadId)}.`,
              threadId: event.threadId,
              projectId: projectForThread(event.threadId),
              occurredAt,
              sequence: stored.sequence,
            });
          } else {
            running.set(key, { threadId: event.threadId, label: agent.title ?? "delegated agent" });
            if (agent.status === "running" || agent.status === "pending") {
              add({
                kind: "agent_started",
                summary: `A delegated agent is ${agent.status} in ${threadTitle(event.threadId)}.`,
                threadId: event.threadId,
                projectId: projectForThread(event.threadId),
                occurredAt,
                sequence: stored.sequence,
              });
            }
          }
          state = { ...state, running };
          break;
        }
        case "thread.pull-request-link-updated": {
          const checks = event.payload.snapshot?.checksState;
          if (checks !== undefined && checks !== null) {
            add({
              kind:
                checks === "passing"
                  ? "ci_passing"
                  : checks === "failing"
                    ? "ci_failing"
                    : "ci_pending",
              summary: `CI is ${checks} on pull request #${event.payload.number} in ${threadTitle(event.threadId)}.`,
              threadId: event.threadId,
              projectId: projectForThread(event.threadId),
              occurredAt,
              sequence: stored.sequence,
            });
          }
          break;
        }
      }
      return state;
    });
    yield* Effect.all(publications, { discard: true });
  });

  const state: TessLiveAwarenessService["Service"]["state"] = Ref.get(stateRef).pipe(
    Effect.map(publicState),
  );

  const exportState: TessLiveAwarenessService["Service"]["exportState"] = Ref.get(stateRef).pipe(
    Effect.map((current): TessEntityLiveState => ({
      enabled: current.enabled,
      focusedThreadId: current.focusedThreadId,
      focusedProjectId: current.focusedProjectId,
      threads: [...current.threads.entries()]
        .map(([threadId, thread]) => ({ threadId, ...thread }))
        .sort((left, right) => left.threadId.localeCompare(right.threadId)),
      projects: [...current.projects.entries()]
        .map(([projectId, title]) => ({ projectId, title }))
        .sort((left, right) => left.projectId.localeCompare(right.projectId)),
      running: [...current.running.entries()]
        .map(([key, run]) => ({ key, ...run }))
        .sort((left, right) => left.key.localeCompare(right.key)),
      items: [...current.items],
    })),
  );

  const importState: TessLiveAwarenessService["Service"]["importState"] = Effect.fn(
    "TessLiveAwarenessService.importState",
  )(function* (next) {
    const imported: LiveState = {
      enabled: next.enabled,
      focusedThreadId: next.focusedThreadId,
      focusedProjectId: next.focusedProjectId,
      threads: new Map(
        next.threads.map((thread) => [
          thread.threadId,
          { title: thread.title, projectId: thread.projectId },
        ]),
      ),
      projects: new Map(next.projects.map((project) => [project.projectId, project.title])),
      running: new Map(
        next.running.map((run) => [run.key, { threadId: run.threadId, label: run.label }]),
      ),
      items: [...next.items],
    };
    yield* Ref.set(stateRef, imported);
    yield* publishState(imported);
  });

  const contextSummary: TessLiveAwarenessService["Service"]["contextSummary"] = Effect.fn(
    "TessLiveAwarenessService.contextSummary",
  )(function* (input) {
    const current = yield* Ref.get(stateRef);
    if (!current.enabled) return "";
    const lines: string[] = [];
    if (current.focusedThreadId !== null) {
      const title = current.threads.get(current.focusedThreadId)?.title ?? "a thread";
      lines.push(`Focused thread: ${title}`);
    }
    if (current.running.size > 0) lines.push(`Running agents: ${current.running.size}`);
    for (const item of current.items) {
      if (item.dismissedAt !== null) continue;
      lines.push(item.summary);
      if (lines.length >= (input?.limit ?? 4)) break;
    }
    return lines.slice(0, input?.limit ?? 4).join("; ");
  });

  const setEnabled: TessLiveAwarenessService["Service"]["setEnabled"] = Effect.fn(
    "TessLiveAwarenessService.setEnabled",
  )(function* (enabled) {
    const next = yield* Ref.modify(stateRef, (current) => {
      const updated = { ...current, enabled };
      return [updated, updated] as const;
    });
    yield* publishState(next);
    return publicState(next);
  });

  const setDismissed = Effect.fn("TessLiveAwarenessService.setDismissed")(function* (
    activityId: string,
    dismissed: boolean,
  ) {
    const nowIso = yield* isoNow;
    const found = yield* Ref.modify(stateRef, (current) => {
      const index = current.items.findIndex((item) => item.id === activityId);
      const existing = index === -1 ? undefined : current.items[index];
      if (existing === undefined) return [undefined, current] as const;
      const item: TessLiveActivityItem = {
        ...existing,
        dismissedAt: dismissed ? nowIso : null,
      };
      const items = current.items.slice();
      items[index] = item;
      return [item, { ...current, items }] as const;
    });
    if (found === undefined) {
      return yield* new TessLiveAwarenessError({
        code: "activity_not_found",
        detail: "Tess does not have that live activity item.",
      });
    }
    yield* publishItem(dismissed ? "activity_dismissed" : "activity_restored", found);
    return { updated: true, item: found } satisfies TessLiveActivityActionResponse;
  });

  return TessLiveAwarenessService.of({
    state,
    exportState,
    importState,
    contextSummary,
    setEnabled,
    dismiss: Effect.fn("TessLiveAwarenessService.dismiss")(function* (activityId: string) {
      return yield* setDismissed(activityId, true);
    }),
    restore: Effect.fn("TessLiveAwarenessService.restore")(function* (activityId: string) {
      return yield* setDismissed(activityId, false);
    }),
    ingest,
    events: Stream.fromPubSub(pubsub),
  });
});

export const layerState = Layer.effect(TessLiveAwarenessService, makeState);

const subscriber = Layer.effectDiscard(
  Effect.gen(function* () {
    const awareness = yield* TessLiveAwarenessService;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    // Live awareness only tracks ongoing activity; start at current head instead of replaying history.
    // A failed cursor read retries: falling back to zero replayed the whole log on a reader worker.
    yield* Effect.gen(function* () {
      const afterSequence = yield* events.latestApplicationSequence.pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Tess live awareness could not read latest event sequence.", { cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- background subscriber: awareness must follow the head, and the capped backoff runs until the fiber is interrupted at shutdown
        Effect.retry(
          Schedule.exponential(Duration.seconds(1)).pipe(
            Schedule.modifyDelay(({ duration }) =>
              Effect.succeed(Duration.min(duration, Duration.minutes(1))),
            ),
          ),
        ),
      );
      yield* Stream.runForEach(events.streamApplicationEvents({ afterSequence }), awareness.ingest);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Tess live awareness stopped reading orchestration events.", { cause }),
      ),
      forkParked,
    );
  }),
).pipe(Layer.provide(layerState));

export const layer = Layer.mergeAll(layerState, subscriber);
