import { type DesktopEnvironmentBootstrap, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createDesktopBootstrapsReader } from "./desktopLocal";
import { desktopLocalBootstrapsAtom } from "./useDesktopLocalBootstraps";

describe("desktop local topology reads", () => {
  it("reuses snapshots when polling returns fresh objects for the same topology", () => {
    const secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    let entries = [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => entries.map((entry) => ({ ...entry })),
    }));

    const connected = reader.readSecondarySnapshot();
    expect(reader.readSecondarySnapshot()).toBe(connected);
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: connected });
    expect(reader.readSecondarySnapshot()).toBe(connected);

    entries = [];
    const empty = reader.readSecondarySnapshot();
    expect(empty).toEqual([]);
    expect(reader.readSecondarySnapshot()).toBe(empty);
  });

  it.each<Partial<DesktopEnvironmentBootstrap>>([
    { id: "wsl:Debian" },
    { httpBaseUrl: "http://127.0.0.1:4001" },
    { wsBaseUrl: "ws://127.0.0.1:4001" },
    { bootstrapToken: "bootstrap-2" },
  ])("publishes bootstrap changes: %j", (change) => {
    let secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [{ ...secondary }],
    }));
    const before = reader.readSecondarySnapshot();
    secondary = { ...secondary, ...change };
    const after = reader.readSecondarySnapshot();
    expect(after).not.toBe(before);
    expect(after).toEqual([secondary]);
    expect(reader.readSecondarySnapshot()).toBe(after);
  });

  it("separates the primary and secondary bootstraps from one read", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };

    const primary = { ...secondary, id: PRIMARY_LOCAL_ENVIRONMENT_ID, label: "Windows" };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [primary, secondary],
    }));

    expect(reader.readResult()).toEqual({ _tag: "Success", primary, secondaries: [secondary] });
  });

  it("retains the last successful snapshot only until another read succeeds", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };
    let readBootstraps = () => [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => readBootstraps(),
    }));

    const connectedSnapshot = reader.readSecondarySnapshot();
    expect(connectedSnapshot).toEqual([secondary]);

    const cause = new Error("IPC unavailable");
    readBootstraps = () => {
      throw cause;
    };
    expect(reader.readResult()).toEqual({ _tag: "Failure", cause });
    expect(reader.readSecondarySnapshot()).toBe(connectedSnapshot);

    readBootstraps = () => [];
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: [] });
    const removedSnapshot = reader.readSecondarySnapshot();
    expect(removedSnapshot).toEqual([]);

    readBootstraps = () => {
      throw new Error("IPC unavailable again");
    };
    expect(reader.readSecondarySnapshot()).toBe(removedSnapshot);
  });
});

describe("desktopLocalBootstrapsAtom polling", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates no interval when the desktop bridge is absent", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const registry = AtomRegistry.make();
    const unmount = registry.mount(desktopLocalBootstrapsAtom);

    expect(registry.get(desktopLocalBootstrapsAtom)).toEqual([]);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    unmount();
    registry.dispose();
  });

  it("pauses while hidden and reads immediately when visibility returns", () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    const documentStub = {
      hidden: false,
      addEventListener: vi.fn((type: string, listener: () => void) => {
        listeners.set(type, listener);
      }),
      removeEventListener: vi.fn((type: string) => {
        listeners.delete(type);
      }),
    };
    const secondary = {
      id: "wsl:default",
      label: "WSL",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };
    const getLocalEnvironmentBootstraps = vi.fn(() => [secondary]);
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentBootstraps } });
    vi.stubGlobal("document", documentStub);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(desktopLocalBootstrapsAtom);
    registry.get(desktopLocalBootstrapsAtom);
    const readsAfterMount = getLocalEnvironmentBootstraps.mock.calls.length;

    vi.advanceTimersByTime(2_000);
    expect(getLocalEnvironmentBootstraps.mock.calls.length).toBe(readsAfterMount + 1);

    documentStub.hidden = true;
    vi.advanceTimersByTime(4_000);
    expect(getLocalEnvironmentBootstraps.mock.calls.length).toBe(readsAfterMount + 1);

    documentStub.hidden = false;
    listeners.get("visibilitychange")?.();
    expect(getLocalEnvironmentBootstraps.mock.calls.length).toBe(readsAfterMount + 2);

    unmount();
    registry.dispose();
    expect(documentStub.removeEventListener).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );
  });
});
