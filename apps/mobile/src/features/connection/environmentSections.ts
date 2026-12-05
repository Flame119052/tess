import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

export interface EnvironmentSections {
  readonly localEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
}

export function splitEnvironmentSections(input: {
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
}): EnvironmentSections {
  return { localEnvironments: input.connectedEnvironments };
}
