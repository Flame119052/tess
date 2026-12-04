import { createBackgroundWorkspaceEnvironmentAtoms } from "@t3tools/client-runtime/state/backgroundWorkspace";

import { connectionAtomRuntime } from "../connection/runtime";

export const backgroundWorkspaceEnvironment =
  createBackgroundWorkspaceEnvironmentAtoms(connectionAtomRuntime);
