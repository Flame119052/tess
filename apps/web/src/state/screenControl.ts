import { createScreenControlEnvironmentAtoms } from "@t3tools/client-runtime/state/screenControl";

import { connectionAtomRuntime } from "../connection/runtime";

export const screenControlEnvironment = createScreenControlEnvironmentAtoms(connectionAtomRuntime);
