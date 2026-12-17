import type { ProviderInstanceSyncWrite } from "@t3tools/client-runtime/state/shared-settings";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { providerInstanceSyncBatch } from "./providerInstanceSyncBatch";

const copy = (machine: string, id: string): ProviderInstanceSyncWrite => ({
  environmentId: EnvironmentId.make(machine),
  instanceId: ProviderInstanceId.make(id),
  instance: { driver: ProviderDriverKind.make("qoder") },
});

describe("provider settings notifications", () => {
  it("rechecks once after concurrent settings pushes and reports every destination once", async () => {
    const laptop = copy("laptop", "personal");
    const work = copy("laptop", "work");
    const spare = copy("spare", "personal");
    const first = Promise.withResolvers<ReadonlyArray<ProviderInstanceSyncWrite>>();
    const sync = vi
      .fn(async () => [laptop, work, spare] as ReadonlyArray<ProviderInstanceSyncWrite>)
      .mockReturnValueOnce(first.promise);
    const announce = vi.fn();
    const batch = providerInstanceSyncBatch(sync, announce);
    const writing = batch.run();
    void batch.run();
    void batch.run();
    expect(sync).toHaveBeenCalledTimes(1);
    first.resolve([laptop]);
    await writing;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenCalledExactlyOnceWith([laptop, work, spare]);
  });

  it("stays quiet for no changes and stops reporting after unmount", async () => {
    const announce = vi.fn();
    const sync = vi
      .fn(async (): Promise<ReadonlyArray<ProviderInstanceSyncWrite>> => [copy("laptop", "work")])
      .mockResolvedValueOnce([]);
    const batch = providerInstanceSyncBatch(sync, announce);
    await batch.run();
    const writing = batch.run();
    void batch.run();
    batch.stop();
    await writing;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(announce).not.toHaveBeenCalled();
  });
});
