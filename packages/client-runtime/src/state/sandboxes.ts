import {
  WS_METHODS,
  type EnvironmentId,
  type SandboxBox,
  type SandboxesProvisionInput,
  type SandboxesRemoveInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Identity is provider + account + immutable box id; a name never selects a box. */
export const sandboxKey = (box: Pick<SandboxBox, "provider" | "accountId" | "boxId">): string =>
  `${box.provider}:${box.accountId}:${box.boxId}`;

export const isSameSandbox = (
  left: Pick<SandboxBox, "provider" | "accountId" | "boxId">,
  right: Pick<SandboxBox, "provider" | "accountId" | "boxId">,
): boolean =>
  left.provider === right.provider &&
  left.accountId === right.accountId &&
  left.boxId === right.boxId;

/** The first identity a list repeats, if any. A repeated identity makes a list untrustworthy for removal. */
export function duplicateSandboxKey(
  boxes: ReadonlyArray<Pick<SandboxBox, "provider" | "accountId" | "boxId">>,
): string | null {
  const seen = new Set<string>();
  for (const box of boxes) {
    const key = sandboxKey(box);
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

// The provider's name bounds, trimmed; the server re-checks.
const PROVISION_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export const validProvisionName = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && PROVISION_NAME.test(trimmed)
    ? trimmed
    : null;
};

export const provisionNameIsValid = (value: string): boolean => validProvisionName(value) !== null;

/** The provider refuses unknown-state boxes, so removal is not offered for them. */
export const canRemoveSandbox = (box: SandboxBox): boolean =>
  box.state !== "unknown" && box.accountId.length > 0 && box.boxId.length > 0;

/** Exact-name confirmation: no trimming, no case folding. */
export const isExactSandboxNameConfirmation = (
  box: Pick<SandboxBox, "name">,
  typed: string,
): boolean => typed === box.name;

export const sandboxRemoveInput = (box: SandboxBox, typed: string): SandboxesRemoveInput | null =>
  isExactSandboxNameConfirmation(box, typed)
    ? { accountId: box.accountId, boxId: box.boxId, confirmedName: typed }
    : null;

export interface ProvisionRequestIntent {
  readonly name: string;
  readonly requestId: string;
}

/** Same name reuses its request id (the provider adopts, not duplicates); a new name gets a fresh one. */
export const resolveProvisionRequestId = (
  intent: ProvisionRequestIntent | null,
  name: string,
  generate: () => string | null,
): string | null => (intent !== null && intent.name === name ? intent.requestId : generate());

export const sandboxProvisionInput = (
  name: string,
  requestId: string,
): SandboxesProvisionInput | null => {
  const valid = validProvisionName(name);
  return valid === null ? null : { name: valid, requestId };
};

/** Sandboxes on one environment, addressed by environment id as everywhere else. */
export function createSandboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:sandboxes:list",
    tag: WS_METHODS.sandboxesList,
    staleTimeMs: 10_000,
  });
  const refreshList = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
    });
  return {
    list,
    refreshList,
    provision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:provision",
      tag: WS_METHODS.sandboxesProvision,
      // One creation per request id at a time.
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.requestId]),
      },
      onSuccess: ({ environmentId }, registry) => refreshList(registry, environmentId),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:remove",
      tag: WS_METHODS.sandboxesRemove,
      // One removal per box identity at a time.
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.accountId, input.boxId]),
      },
      onSuccess: ({ environmentId }, registry) => refreshList(registry, environmentId),
    }),
  };
}

export type SandboxEnvironmentAtoms<R, E> = ReturnType<typeof createSandboxEnvironmentAtoms<R, E>>;
