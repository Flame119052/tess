import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { startSharedSettingsSync } from "./sharedSettingsSync";

it("replays after reconnect, retries a transient failure, and never sends from a read-only source", async () => {
  const a = EnvironmentId.make("home-a");
  const b = EnvironmentId.make("home-b");
  const revision = { origin: a, timestamp: 10, clock: { [a]: 1 }, home: true };
  const source = {
    environmentId: a,
    generation: 1,
    writable: false,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      worktreesDirectory: "/foreign",
      sharedSettingsRevisions: { sidebarAutoSettleAfterDays: revision },
    },
  };
  const target = {
    environmentId: b,
    generation: 1,
    writable: true,
    settings: DEFAULT_SERVER_SETTINGS,
  };
  let machines: Array<{
    environmentId: EnvironmentId;
    generation: number;
    writable: boolean;
    settings: ServerSettings;
  }> = [source];
  let changed = () => {};
  let retry = () => {};
  let markScheduled!: () => void;
  const scheduled = new Promise<void>((resolve) => {
    markScheduled = resolve;
  });
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const stop = startSharedSettingsSync({
    read: () => machines,
    subscribe: (callback) => {
      changed = callback;
      return () => {};
    },
    send,
    schedule: (callback) => {
      retry = callback;
      markScheduled();
      return () => {};
    },
  });
  machines = [source, target];
  changed();
  expect(send).not.toHaveBeenCalled();
  machines = [{ ...source, writable: true }, target];
  changed();
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith({
    environmentId: b,
    input: {
      patch: { sidebarAutoSettleAfterDays: 14 },
      sharedSettingsReplay: { sidebarAutoSettleAfterDays: revision },
    },
  });
  await scheduled;
  retry();
  expect(send).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  machines = [
    { ...source, writable: true },
    {
      ...target,
      settings: {
        ...target.settings,
        sidebarAutoSettleAfterDays: 14,
        sharedSettingsRevisions: { sidebarAutoSettleAfterDays: revision },
      },
    },
  ];
  changed();
  expect(send).toHaveBeenCalledTimes(2);
  stop();
});
