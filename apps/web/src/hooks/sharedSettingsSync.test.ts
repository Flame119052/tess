import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { saveSharedSettingsWrites, startSharedSettingsSync } from "./sharedSettingsSync";

it("waits for the origin revision and the connected replay before completing a save", async () => {
  const origin = EnvironmentId.make("origin");
  const peer = EnvironmentId.make("peer");
  const revision = { origin, timestamp: 1, home: true, clock: { [origin]: 1 } };
  let resolveOrigin!: (value: unknown) => void;
  let resolvePeer!: (value: unknown) => void;
  const persist = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOrigin = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePeer = resolve;
        }),
    );
  const pending = saveSharedSettingsWrites(
    { environmentId: origin, input: { patch: { sidebarAutoSettleAfterDays: 14 } } },
    [],
    [{ environmentId: peer, settings: DEFAULT_SERVER_SETTINGS }],
    persist,
  );
  expect(persist).toHaveBeenCalledTimes(1);
  resolveOrigin({
    _tag: "Success",
    value: {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sharedSettingsRevisions: { sidebarAutoSettleAfterDays: revision },
    },
  });
  await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
  expect(persist).toHaveBeenLastCalledWith({
    environmentId: peer,
    input: {
      patch: { sidebarAutoSettleAfterDays: 14 },
      sharedSettingsReplay: { sidebarAutoSettleAfterDays: revision },
    },
  });
  resolvePeer({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
  expect(await pending).toHaveLength(2);
});

it("does not send to peers when the origin save fails and reports a peer failure", async () => {
  const origin = EnvironmentId.make("origin");
  const peer = EnvironmentId.make("peer");
  const request = { environmentId: origin, input: { patch: { sidebarAutoSettleAfterDays: 14 } } };
  const targets = [{ environmentId: peer, settings: DEFAULT_SERVER_SETTINGS }];
  const failure = { _tag: "Failure" as const };
  const rejected = vi.fn().mockResolvedValue(failure);
  expect(await saveSharedSettingsWrites(request, [], targets, rejected)).toEqual([
    { request, result: failure },
  ]);
  expect(rejected).toHaveBeenCalledOnce();
  const revision = { origin, timestamp: 1, home: true, clock: { [origin]: 1 } };
  const saved = {
    _tag: "Success" as const,
    value: {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sharedSettingsRevisions: { sidebarAutoSettleAfterDays: revision },
    },
  };
  const partial = vi.fn().mockResolvedValueOnce(saved).mockResolvedValueOnce(failure);
  const outcomes = await saveSharedSettingsWrites(request, [], targets, partial);
  expect(outcomes.map(({ result }) => result._tag)).toEqual(["Success", "Failure"]);
});

it("replays the persisted model instead of the local fallback", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const instanceId = ProviderInstanceId.make("custom");
  const driver = ProviderDriverKind.make("codex");
  const selection = { instanceId, model: "saved", options: [] };
  const revision = { origin: a, timestamp: 1, home: true, clock: { [a]: 1 } };
  const source = {
    environmentId: a,
    generation: 1,
    writable: true,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: false } },
      sharedSettingsTextGenerationSelection: selection,
      sharedSettingsRevisions: { textGenerationModelSelection: revision },
    },
  };
  const target = {
    environmentId: b,
    generation: 1,
    writable: true,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver, enabled: true } },
    },
  };
  const send = vi.fn().mockResolvedValue(true);
  const stop = startSharedSettingsSync({
    read: () => [source, target],
    subscribe: () => () => {},
    send,
    schedule: () => () => {},
  });
  expect(send).toHaveBeenCalledWith({
    environmentId: b,
    input: {
      patch: { textGenerationModelSelection: selection },
      sharedSettingsReplay: { textGenerationModelSelection: revision },
    },
  });
  stop();
});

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
