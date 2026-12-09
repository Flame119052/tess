import {
  AuthOrchestrationOperateScope,
  TESS_ENTITY_HOST_APPROVE_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_MACHINE_SETUP_EVENTS_PATH,
  TESS_MACHINE_SETUP_PREFLIGHT_PATH,
  TESS_MACHINE_SETUP_STEP_CONTROL_PATH,
  TessEntityHostId,
  TessEntityMachineSetup,
  TessMachineSetupEvent,
  TessMachineSetupPreflight,
  type TessEntityMachineSetupStep,
} from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";

export async function onboardingRequest(
  prepared: PreparedConnection,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const authorization = prepared.httpAuthorization;
  const headers = new Headers(init.headers);
  if (authorization !== null) {
    if (authorization._tag !== "Bearer") throw new Error("Setup needs a browser or bearer session.");
    headers.set("authorization", `Bearer ${authorization.token}`);
  }
  const response = await fetch(new URL(path, prepared.httpBaseUrl), {
    ...init,
    credentials: authorization === null ? "include" : "same-origin",
    headers,
  });
  if (!response.ok) throw new Error(`Setup service answered ${response.status}.`);
  return response;
}

const decodePreflight = Schema.decodeUnknownSync(TessMachineSetupPreflight);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessMachineSetupEvent));
const decodeHost = Schema.Struct({
  hostId: TessEntityHostId,
  machineSetup: Schema.optionalKey(TessEntityMachineSetup),
});
const decodeEntity = Schema.decodeUnknownSync(Schema.Struct({
  localHostId: TessEntityHostId,
  hosts: Schema.Array(decodeHost),
}));
const decodeApproval = Schema.decodeUnknownSync(Schema.Struct({ host: decodeHost }));
const decodeControl = Schema.decodeUnknownSync(Schema.Struct({ setup: TessEntityMachineSetup }));

export async function readSetupPreflight(prepared: PreparedConnection, signal: AbortSignal) {
  const response = await onboardingRequest(prepared, TESS_MACHINE_SETUP_PREFLIGHT_PATH, { signal });
  return decodePreflight(await response.json());
}

async function readLocalSetup(prepared: PreparedConnection, signal?: AbortSignal) {
  const response = await onboardingRequest(prepared, TESS_ENTITY_STATUS_PATH, signal ? { signal } : {});
  const entity = decodeEntity(await response.json());
  return entity.hosts.find((host) => host.hostId === entity.localHostId);
}

function postSetup(prepared: PreparedConnection, path: string, body: object) {
  return onboardingRequest(prepared, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

type Status = TessEntityMachineSetup["state"] | "unknown";
type Progress = {
  readonly state: Status;
  readonly steps: readonly TessEntityMachineSetupStep[];
  readonly detail: string | null;
  readonly streamConnected: boolean;
};

const emptyProgress: Progress = { state: "unknown", steps: [], detail: null, streamConnected: false };

export const setupStepFraction = (step: TessEntityMachineSetupStep) => {
  if (step.state === "completed" || step.state === "skipped") return 1;
  return step.bytesTotal && step.bytesDone ? Math.min(1, step.bytesDone / step.bytesTotal) : 0;
};

function createSetupFeed(prepared: PreparedConnection) {
  let progress = emptyProgress;
  let revision = 0;
  const stepVersions = new Map<string, number>();
  const listeners = new Set<() => void>();
  let abort: AbortController | null = null;

  const publish = (next: Progress) => {
    progress = next;
    for (const listener of listeners) listener();
  };

  function mergeSnapshot(setup: TessEntityMachineSetup | undefined, requestedAt: number) {
    if (!setup) return;
    const current = new Map(progress.steps.map((step) => [step.id, step]));
    const steps = setup.steps.map((step) => {
      const live = current.get(step.id);
      current.delete(step.id);
      return (stepVersions.get(step.id) ?? 0) > requestedAt && live ? live : step;
    });
    const newerEvent = revision > requestedAt;
    publish({
      state: newerEvent ? progress.state : setup.state,
      detail: newerEvent ? progress.detail : setup.detail,
      steps: [...steps, ...current.values()],
      streamConnected: progress.streamConnected,
    });
  }

  function apply(event: TessMachineSetupEvent) {
    revision += 1;
    const step = event.step;
    if (step) {
      stepVersions.set(step.id, revision);
      const steps = progress.steps.some(({ id }) => id === step.id)
        ? progress.steps.map((candidate) => candidate.id === step.id ? step : candidate)
        : [...progress.steps, step];
      publish({ ...progress, steps });
      return;
    }
    const state = event.type === "job-completed" ? "ready"
      : event.type === "job-failed" ? "setup_failed"
      : event.type === "job-started" ? "setting_up"
      : progress.state;
    publish({ ...progress, state, detail: event.detail });
  }

  async function refresh(signal: AbortSignal) {
    const before = revision;
    const local = await readLocalSetup(prepared, signal);
    if (!signal.aborted && (before === 0 || progress.state === "setting_up")) {
      mergeSnapshot(local?.machineSetup, before);
    }
  }

  async function stream(signal: AbortSignal) {
    const response = await onboardingRequest(prepared, TESS_MACHINE_SETUP_EVENTS_PATH, { signal });
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new Error("Setup progress stream is unavailable.");
    }
    publish({ ...progress, streamConnected: true });
    void refresh(signal).catch(() => undefined);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        pending += value;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop() ?? "";
        for (const frame of frames) {
          const payload = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          const event = decodeEvent(payload);
          if (Option.isSome(event)) apply(event.value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  function connect() {
    const controller = new AbortController();
    abort = controller;
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const reconnect = () => {
      void stream(signal).catch(() => undefined).then(() => {
        if (signal.aborted) return;
        publish({ ...progress, streamConnected: false });
        retry = setTimeout(reconnect, 3_000);
      });
    };
    signal.addEventListener("abort", () => {
      clearTimeout(retry);
      publish({ ...progress, streamConnected: false });
    }, { once: true });
    void refresh(signal).catch(() => undefined);
    reconnect();
  }

  return {
    getSnapshot: () => progress,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) abort?.abort();
      };
    },
    async start() {
      const local = await readLocalSetup(prepared);
      if (!local) throw new Error("This computer is missing from Tess’s machine list.");
      const before = revision;
      const response = await postSetup(prepared, TESS_ENTITY_HOST_APPROVE_PATH, { hostId: local.hostId });
      mergeSnapshot(decodeApproval(await response.json()).host.machineSetup, before);
    },
    async control(stepId: string, action: "retry" | "cancel") {
      const before = revision;
      const response = await postSetup(prepared, TESS_MACHINE_SETUP_STEP_CONTROL_PATH, { stepId, action });
      mergeSnapshot(decodeControl(await response.json()).setup, before);
    },
  };
}

const feeds = new Map<string, { prepared: PreparedConnection; feed: ReturnType<typeof createSetupFeed> }>();
const noSubscription = () => () => {};
const getEmpty = () => emptyProgress;

function setupFeed(prepared: PreparedConnection) {
  const key = prepared.environmentId;
  const cached = feeds.get(key);
  if (cached?.prepared === prepared) return cached.feed;
  const feed = createSetupFeed(prepared);
  feeds.set(key, { prepared, feed });
  return feed;
}

export function useTessMachineSetupProgress(enabled = true) {
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const feed = enabled && allowed && prepared ? setupFeed(prepared) : null;
  const progress = useSyncExternalStore(feed?.subscribe ?? noSubscription, feed?.getSnapshot ?? getEmpty);
  const percent = progress.steps.length
    ? Math.min(progress.state === "ready" ? 100 : 99, Math.floor(
      100 * progress.steps.reduce((sum, step) => sum + setupStepFraction(step), 0) / progress.steps.length,
    ))
    : 0;
  return {
    ...progress,
    percent,
    isGettingReady: progress.state === "setting_up",
    prepared: allowed ? prepared : null,
    start: feed?.start,
    control: feed?.control,
  };
}
