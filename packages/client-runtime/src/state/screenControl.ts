import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createScreenControlEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:screen-control:status",
      tag: WS_METHODS.screenControlStatus,
      staleTimeMs: 2_000,
      refreshIntervalMs: 3_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:screen-control:events",
      tag: WS_METHODS.subscribeScreenControlEvents,
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
      idleTtlMs: 0,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:screen-control:start",
      tag: WS_METHODS.screenControlStart,
    }),
    act: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:screen-control:act",
      tag: WS_METHODS.screenControlAct,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:screen-control:stop",
      tag: WS_METHODS.screenControlStop,
    }),
  };
}
