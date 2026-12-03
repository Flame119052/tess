import { createComputerUseEnvironmentAtoms } from "@t3tools/client-runtime/state/computerUse";

import { connectionAtomRuntime } from "../connection/runtime";

export const computerUseEnvironment = createComputerUseEnvironmentAtoms(connectionAtomRuntime);
