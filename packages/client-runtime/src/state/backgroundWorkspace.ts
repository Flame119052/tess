import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createBackgroundWorkspaceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:background-workspace:status",
      tag: WS_METHODS.backgroundWorkspaceStatus,
      staleTimeMs: 2_000,
      refreshIntervalMs: 3_000,
    }),
    snapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:background-workspace:snapshot",
      tag: WS_METHODS.backgroundWorkspaceSnapshot,
      staleTimeMs: 1_000,
      idleTtlMs: 0,
      refreshIntervalMs: 2_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:background-workspace:events",
      tag: WS_METHODS.subscribeBackgroundWorkspaceEvents,
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
      idleTtlMs: 0,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:background-workspace:start",
      tag: WS_METHODS.backgroundWorkspaceStart,
    }),
    act: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:background-workspace:act",
      tag: WS_METHODS.backgroundWorkspaceAct,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:background-workspace:stop",
      tag: WS_METHODS.backgroundWorkspaceStop,
    }),
  };
}
