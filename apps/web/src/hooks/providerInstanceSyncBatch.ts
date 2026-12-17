import type { ProviderInstanceSyncWrite } from "@t3tools/client-runtime/state/shared-settings";

export function providerInstanceSyncBatch(
  sync: () => Promise<ReadonlyArray<ProviderInstanceSyncWrite>>,
  announce: (written: ReadonlyArray<ProviderInstanceSyncWrite>) => void,
) {
  let active = true;
  let running = false;
  let recheck = false;
  const run = async () => {
    if (!active) return;
    // Each completed target pushes its settings while the other targets are still writing.
    if (running) {
      recheck = true;
      return;
    }
    running = true;
    const written = new Map<string, ProviderInstanceSyncWrite>();
    try {
      do {
        recheck = false;
        for (const write of await sync()) {
          written.set(JSON.stringify([write.environmentId, write.instanceId]), write);
        }
      } while (active && recheck);
    } finally {
      running = false;
    }
    if (active && written.size > 0) announce([...written.values()]);
  };
  return {
    run,
    stop: () => {
      active = false;
    },
  };
}
