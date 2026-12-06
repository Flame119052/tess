import { normalizeTessEnvAliases } from "./tessEnvironment.ts";

// Shared modules also load in browser bundles; only Node and Electron have a process environment.
if (typeof process !== "undefined" && process.env !== undefined) {
  normalizeTessEnvAliases(process.env);
}
