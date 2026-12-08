import * as NodeEvents from "node:events";
import { afterEach, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  windows: [] as ReturnType<typeof fakeWindow>[],
  register: vi.fn(() => true),
  unregister: vi.fn(),
  displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
}));
vi.mock("electron", () => ({
  BrowserWindow: function (options: Electron.BrowserWindowConstructorOptions) {
    const window = fakeWindow();
    window.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 72,
      height: options.height ?? 72,
    };
    native.windows.push(window);
    return window;
  },
  globalShortcut: { register: native.register, unregister: native.unregister },
  screen: Object.assign(new NodeEvents.EventEmitter(), {
    getAllDisplays: () => native.displays,
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  }),
}));

import { screen } from "electron";
import {
  createDesktopPresence,
  desktopPresence,
  PRESENCE_STOP_SHORTCUT,
} from "./DesktopPresence.ts";
import * as Channels from "../ipc/channels.ts";

let nextId = 100;

function fakeWindow() {
  let visible = false;
  let destroyed = false;
  let opacity = 1;
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    id: nextId++,
    mainFrame: {},
    getURL: () => "t3://app/overlay/orb",
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    bounds: { x: 0, y: 0, width: 72, height: 72 },
    webContents: contents,
    isDestroyed: () => destroyed,
    isFocused: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    hide: vi.fn(() => {
      visible = false;
    }),
    showInactive: vi.fn(() => {
      visible = true;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      window.emit("closed");
    }),
    getBounds: () => window.bounds,
    setBounds: vi.fn((bounds: Electron.Rectangle) => {
      window.bounds = bounds;
    }),
    setSize: vi.fn((width: number, height: number) => {
      window.bounds = { ...window.bounds, width, height };
    }),
    setContentProtection: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setHiddenInMissionControl: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setOpacity: vi.fn((next: number) => {
      opacity = next;
    }),
    getOpacity: () => opacity,
    setAspectRatio: vi.fn(),
    loadURL: vi.fn(async () => undefined),
  });
  return window;
}

afterEach(() => {
  vi.useRealTimers();
  desktopPresence()?.dispose();
  native.windows.length = 0;
  vi.clearAllMocks();
});

it("creates click-through glow per display, registers emergency stop, and cleans up", () => {
  vi.useFakeTimers();
  const main = fakeWindow();
  const controller = createDesktopPresence({
    main: main as unknown as Electron.BrowserWindow,
    applicationUrl: "t3://app/",
    platform: "darwin",
    preload: "/preload",
    settings: undefined,
    savedBounds: undefined,
    persistBounds: vi.fn(),
    reveal: vi.fn(),
  });
  controller.setState({
    realScreenActive: true,
    onboardingActive: true,
    introActive: false,
    voiceState: "idle",
    muted: false,
    needsYou: false,
    boardActive: true,
  });
  expect(native.windows).toHaveLength(1);
  const glow = native.windows[0]!;
  expect(glow.loadURL).toHaveBeenCalledWith("t3://app/overlay/glow?originx=0&originy=0");
  expect(glow.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true });
  expect(glow.setAlwaysOnTop).toHaveBeenCalledWith(true, "screen-saver");
  expect(glow.setContentProtection).toHaveBeenCalledWith(true);
  expect(glow.showInactive).not.toHaveBeenCalled();
  glow.emit("ready-to-show");
  expect(glow.showInactive).toHaveBeenCalledOnce();
  expect(native.register).toHaveBeenCalledWith(PRESENCE_STOP_SHORTCUT, expect.any(Function));
  controller.sendAction("stop-all");
  expect(main.webContents.send).toHaveBeenCalledWith(
    Channels.PRESENCE_ACTION_EVENT_CHANNEL,
    "stop-all",
  );
  native.displays.push({ id: 2, bounds: { x: 1920, y: 0, width: 1280, height: 720 } });
  screen.emit("display-added");
  expect(native.windows).toHaveLength(2);
  const secondGlow = native.windows[1]!;
  secondGlow.emit("ready-to-show");
  vi.advanceTimersByTime(250);
  native.displays[1]!.bounds.width = 1440;
  screen.emit("display-metrics-changed");
  expect(secondGlow.bounds.width).toBe(1440);
  native.displays.pop();
  screen.emit("display-removed");
  expect(secondGlow.destroy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(250);
  expect(secondGlow.destroy).toHaveBeenCalledOnce();
  controller.dispose();
  expect(glow.destroy).toHaveBeenCalledOnce();
  expect(native.unregister).toHaveBeenCalledWith(PRESENCE_STOP_SHORTCUT);
});

it("keeps onboarding hidden, then creates a square orb, persists resize, and reveals on click", () => {
  const main = fakeWindow();
  const persistBounds = vi.fn();
  const reveal = vi.fn();
  const controller = createDesktopPresence({
    main: main as unknown as Electron.BrowserWindow,
    applicationUrl: "t3://app/",
    platform: "darwin",
    preload: "/preload",
    settings: undefined,
    savedBounds: undefined,
    persistBounds,
    reveal,
  });
  expect(native.windows).toHaveLength(0);
  controller.setState({
    realScreenActive: false,
    onboardingActive: false,
    introActive: false,
    voiceState: "listening",
    muted: true,
    needsYou: true,
    boardActive: true,
  });
  const orb = native.windows[0]!;
  expect(orb.bounds.width).toBe(72);
  orb.emit("ready-to-show");
  expect(orb.showInactive).toHaveBeenCalledOnce();
  controller.resizeOrb(300);
  expect(orb.bounds.width).toBe(200);
  expect(orb.bounds.height).toBe(200);
  expect(persistBounds).toHaveBeenCalledWith(orb.bounds);
  controller.sendAction("reveal");
  expect(reveal).toHaveBeenCalledOnce();
  expect(controller.getState().needsYou).toBe(true);
});

it("previews without real control and keeps the latest preview alive until its cleanup", () => {
  vi.useFakeTimers();
  const main = fakeWindow();
  const controller = createDesktopPresence({
    main: main as unknown as Electron.BrowserWindow,
    applicationUrl: "t3://app/",
    platform: "darwin",
    preload: "/preload",
    settings: undefined,
    savedBounds: undefined,
    persistBounds: vi.fn(),
    reveal: vi.fn(),
  });
  const first = controller.previewGlow();
  const glow = native.windows[0]!;
  glow.emit("ready-to-show");
  vi.advanceTimersByTime(250);
  expect(glow.showInactive).toHaveBeenCalledOnce();
  expect(controller.getState().realScreenActive).toBe(false);
  expect(native.register).not.toHaveBeenCalled();
  const second = controller.previewGlow();
  first();
  expect(glow.destroy).not.toHaveBeenCalled();
  second();
  expect(glow.destroy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(250);
  expect(glow.destroy).toHaveBeenCalledOnce();
});
