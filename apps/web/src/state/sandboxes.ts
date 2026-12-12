import { useAtomValue } from "@effect/atom-react";
import { createSandboxEnvironmentAtoms } from "@t3tools/client-runtime/state/sandboxes";
import type { EnvironmentId, SandboxBox } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentQuery } from "./query";

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime);

export interface PrimarySandboxes {
  /** The primary (this machine's) environment sandboxes are managed on, or null. */
  readonly environmentId: EnvironmentId | null;
  readonly boxes: ReadonlyArray<SandboxBox>;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
  /** Effective permission for each write, from the command's own permission atom. */
  readonly canProvision: boolean;
  readonly canRemove: boolean;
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
  return {
    environmentId,
    boxes: query.data?.boxes ?? [],
    error: query.error,
    isPending: query.isPending,
    refresh: query.refresh,
    canProvision,
    canRemove,
  };
}
