import { useAtomValue } from "@effect/atom-react";
import { createSandboxEnvironmentAtoms } from "@t3tools/client-runtime/state/sandboxes";
import type { EnvironmentId, SandboxBox, SandboxManagedLink } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { usePrimaryEnvironmentId } from "./environments";
import { peerLinkEnvironment } from "./peerLinks";
import { useEnvironmentQuery } from "./query";

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  onRetired: (registry, environmentId) => peerLinkEnvironment.refreshLinks(registry, environmentId),
});

export interface PrimarySandboxes {
  /** The primary (this machine's) environment sandboxes are managed on, or null. */
  readonly environmentId: EnvironmentId | null;
  readonly boxes: ReadonlyArray<SandboxBox>;
  /** Managed records for the primary environment; older servers omit them. */
  readonly links?: ReadonlyArray<SandboxManagedLink>;
  readonly error: string | null;
  readonly isPending: boolean;
  /** Cached boxes are on screen while a refetch runs. */
  readonly isRefreshing: boolean;
  readonly refresh: () => void;
  /** Effective permission for each write, from the command's own permission atom. */
  readonly canProvision: boolean;
  readonly canRemove: boolean;
  readonly canAdopt?: boolean;
  readonly canForgetManaged?: boolean;
}

/** Primary environment only; subscribes to nothing while `enabled` is false. */
export function usePrimarySandboxes(enabled: boolean): PrimarySandboxes {
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    enabled && environmentId !== null
      ? sandboxEnvironment.list({ environmentId, input: {} })
      : null,
  );
  const canProvision = useAtomValue(sandboxEnvironment.provision.permissionAtom(environmentId));
  const canRemove = useAtomValue(sandboxEnvironment.remove.permissionAtom(environmentId));
  const canAdopt = useAtomValue(sandboxEnvironment.adopt.permissionAtom(environmentId));
  const canForgetManaged = useAtomValue(
    sandboxEnvironment.forgetManaged.permissionAtom(environmentId),
  );
  return {
    environmentId,
    boxes: query.data?.boxes ?? [],
    links: query.data?.links ?? [],
    error: query.error,
    isPending: query.isPending,
    isRefreshing: query.isRefreshing,
    refresh: query.refresh,
    canProvision,
    canRemove,
    canAdopt,
    canForgetManaged,
  };
}
