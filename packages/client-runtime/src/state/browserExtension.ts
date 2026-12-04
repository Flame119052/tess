import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createBrowserExtensionEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:browser-extension:status",
      tag: WS_METHODS.browserExtensionStatus,
      staleTimeMs: 2_000,
      refreshIntervalMs: 3_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:browser-extension:events",
      tag: WS_METHODS.subscribeBrowserExtensionEvents,
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
      idleTtlMs: 0,
    }),
    pairStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:browser-extension:pair-start",
      tag: WS_METHODS.browserExtensionPairStart,
    }),
    unpair: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:browser-extension:unpair",
      tag: WS_METHODS.browserExtensionUnpair,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:browser-extension:open",
      tag: WS_METHODS.browserExtensionOpen,
    }),
    act: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:browser-extension:act",
      tag: WS_METHODS.browserExtensionAct,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:browser-extension:stop",
      tag: WS_METHODS.browserExtensionStop,
    }),
  };
}
