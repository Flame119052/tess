import "@t3tools/shared/initializeTessEnvironment";
// @effect-diagnostics nodeBuiltinImport:off -- The service launcher starts before the CLI runtime.
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { isEntrypoint } from "./entrypoint.ts";

// Keep the executable's module URL so its modules find the native packages beside it.
function loadExecutableModule(source: Uint8Array | string): unknown {
  const require = NodeModule.createRequire(import.meta.url);
  // require() resolves links in the executable path, such as a Windows junction.
  const cliUrl = NodeURL.pathToFileURL(require.resolve(process.execPath)).href;
  const hook = NodeModule.registerHooks({
    load(url, context, next) {
      if (url !== cliUrl) return next(url, context);
      return {
        format: "module",
        source,
        shortCircuit: true,
      };
    },
  });
  try {
    return require(process.execPath);
  } finally {
    hook.deregister();
  }
}

async function loadCliMain(): Promise<typeof import("./binMain.ts")> {
  if (!NodeSea.isSea()) return import("./binMain.ts");
  return loadExecutableModule(
    new Uint8Array(NodeSea.getRawAsset("binMain.mjs")),
  ) as typeof import("./binMain.ts");
}

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  // Logs go to stdout and stderr, which may be a closed desktop launcher pipe or a log file on
  // a full disk. Node emits a failed write as an unhandled stream error that crashes the process
  // and skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  // The launcher owns shutdown until its child exits, so it bypasses the Effect CLI runtime.
  // A service unit passes nothing, or on Windows the launcher's own flags; help and anything
  // else go through the full CLI.
  const launcher =
    process.argv[2] === "__service-launcher" ? await import("./cli/serviceLauncher.ts") : undefined;
  const launcherOptions = launcher?.parseServiceLauncherArgs(process.argv.slice(3));
  if (launcher !== undefined && launcherOptions !== undefined) {
    await launcher.runServiceLauncherCli(launcherOptions);
  } else if (process.argv[2] === "__process-launcher") {
    // Single executables host the launcher here; other builds start process-launcher.mjs directly.
    const { runProcessLauncher } = await import("./process/processLauncherWorker.ts");
    runProcessLauncher();
  } else if (process.argv[2] === "__tts-worker" && process.send !== undefined) {
    const { ttsWorkerSource } = await import("./speech/ttsWorker.ts");
    loadExecutableModule(`const baseUrl = ${JSON.stringify(import.meta.url)};\n${ttsWorkerSource}`);
  } else {
    const { runCliCommand } = await loadCliMain();
    await runCliCommand();
  }
}
