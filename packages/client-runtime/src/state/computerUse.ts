import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createComputerUseEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:computer-use:status",
      tag: WS_METHODS.computerUseStatus,
      staleTimeMs: 1_500,
      refreshIntervalMs: 2_500,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:computer-use:events",
      tag: WS_METHODS.subscribeComputerUseEvents,
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
      idleTtlMs: 0,
    }),
    route: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:route",
      tag: WS_METHODS.computerUseRoute,
    }),
    answerDelegation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:answer-delegation",
      tag: WS_METHODS.computerUseAnswerDelegation,
    }),
    stopAll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:stop-all",
      tag: WS_METHODS.computerUseStopAll,
    }),
  };
}
