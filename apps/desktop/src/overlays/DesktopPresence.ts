// @effect-diagnostics globalDate:off globalTimers:off -- Electron window opacity fades run at the native windowing boundary outside Effect fibers.
import type {
  ClientSettings,
  DesktopPresenceAction,
  DesktopPresenceState,
} from "@t3tools/contracts";
import { BrowserWindow, globalShortcut, screen } from "electron";

import * as Channels from "../ipc/channels.ts";
import type { PresenceOrbBounds } from "../settings/DesktopAppSettings.ts";
import { registerPresenceOverlay } from "./trustedOverlay.ts";
import { orbSize, overlayUrl, presenceVisibility } from "./visibility.ts";

const initialState: DesktopPresenceState = {
  needsYou: false,
  boardActive: false,
  realScreenActive: false,
  onboardingActive: true,
  introActive: true,
  voiceState: "idle",
  muted: false,
};
export const PRESENCE_STOP_SHORTCUT = "CommandOrControl+Shift+Escape";
interface PresenceController {
  readonly previewGlow: () => () => void;
  readonly dispose: () => void;
  readonly sendAction: (action: DesktopPresenceAction) => void;
  readonly getState: () => DesktopPresenceState;
  readonly setState: (state: DesktopPresenceState) => void;
  readonly configure: (settings: ClientSettings) => void;
  readonly resizeOrb: (size: number) => void;
  readonly setGlowInteractive: (interactive: boolean) => void;
}
let current: PresenceController | undefined;

export const desktopPresence = () => current;

export function createDesktopPresence(options: {
  readonly main: BrowserWindow;
  readonly applicationUrl: string;
  readonly preload: string;
  readonly platform: string;
  readonly settings: ClientSettings | undefined;
  readonly savedBounds: PresenceOrbBounds | undefined;
  readonly persistBounds: (bounds: PresenceOrbBounds) => void;
  readonly reveal: () => void;
  readonly onShortcutUnavailable?: () => void;
}): PresenceController {
  current?.dispose();
  let state = initialState;
  let settings = options.settings;
  let savedBounds = options.savedBounds;
  let orb: BrowserWindow | undefined;
  const glows = new Map<number, BrowserWindow>();
  const ready = new WeakSet<BrowserWindow>();
  const opacityFades = new WeakMap<BrowserWindow, ReturnType<typeof setInterval>>();
  let shortcutRegistered = false;
  let disposed = false;
  let previewToken: object | undefined;

  const sendAction = (action: DesktopPresenceAction) => {
    if (action === "reveal") options.reveal();
    else if (!options.main.isDestroyed()) {
      options.main.webContents.send(Channels.PRESENCE_ACTION_EVENT_CHANNEL, action);
    }
  };
  const stopOpacityFade = (window: BrowserWindow) => {
    const fade = opacityFades.get(window);
    if (fade !== undefined) clearInterval(fade);
    opacityFades.delete(window);
  };
  const fadeOpacity = (window: BrowserWindow, target: number, done?: () => void) => {
    stopOpacityFade(window);
    const start = window.getOpacity();
    if (Math.abs(start - target) < 0.01 || window.isDestroyed()) {
      if (!window.isDestroyed()) window.setOpacity(target);
      done?.();
      return;
    }
    const startedAt = Date.now();
    const fade = setInterval(() => {
      if (window.isDestroyed()) {
        stopOpacityFade(window);
        return;
      }
      const progress = Math.min(1, (Date.now() - startedAt) / 200);
      window.setOpacity(start + (target - start) * progress);
      if (progress === 1) {
        stopOpacityFade(window);
        done?.();
      }
    }, 16);
    fade.unref();
    opacityFades.set(window, fade);
  };
  const destroyGlow = (window: BrowserWindow) => {
    if (window.isDestroyed()) return;
    if (!window.isVisible()) {
      stopOpacityFade(window);
      window.destroy();
      return;
    }
    fadeOpacity(window, 0, () => {
      if (!window.isDestroyed()) window.destroy();
    });
  };
  const create = (surface: "glow" | "orb", bounds: Electron.Rectangle) => {
    // Share the main window's default session and preload; bootstrap IPC is read-only for overlays.
    const window = new BrowserWindow({
      ...bounds,
      show: false,
      transparent: true,
      frame: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      resizable: surface === "orb",
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      ...(surface === "orb" ? { minWidth: 56, minHeight: 56, maxWidth: 200, maxHeight: 200 } : {}),
      webPreferences: {
        preload: options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webgl: false,
      },
    });
    window.setContentProtection(true);
    window.setOpacity(surface === "glow" ? 0 : 1);
    window.setAlwaysOnTop(true, surface === "glow" ? "screen-saver" : "floating");
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    if (options.platform === "darwin") window.setHiddenInMissionControl(true);
    if (surface === "glow") window.setIgnoreMouseEvents(true, { forward: true });
    else window.setAspectRatio(1);
    const url = overlayUrl(options.applicationUrl, surface, bounds);
    const unregister = registerPresenceOverlay(window.webContents.id, {
      frame: () => window.webContents.mainFrame,
      url: () => window.webContents.getURL(),
      expectedUrl: url,
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, target) => {
      if (target !== url) event.preventDefault();
    });
    window.once("closed", unregister);
    window.webContents.on("render-process-gone", () => {
      ready.delete(window);
      window.hide();
    });
    window.webContents.on("did-fail-load", () => {
      ready.delete(window);
      window.hide();
    });
    window.once("ready-to-show", () => {
      ready.add(window);
      sync();
    });
    void window.loadURL(url).catch(() => undefined);
    return window;
  };
  const show = (window: BrowserWindow, visible: boolean) => {
    if (window.isDestroyed()) return;
    if (visible && ready.has(window)) {
      window.webContents.send(Channels.PRESENCE_STATE_CHANNEL, state);
      if (!window.isVisible()) {
        window.showInactive();
        fadeOpacity(window, 1);
      }
    } else window.hide();
  };
  const placeOrb = () => {
    if (!orb || orb.isDestroyed()) return;
    const work = screen.getDisplayMatching(orb.getBounds()).workArea;
    const bounds = orb.getBounds();
    const size = orbSize(bounds.width);
    orb.setBounds({
      x: Math.max(work.x, Math.min(bounds.x, work.x + work.width - size)),
      y: Math.max(work.y, Math.min(bounds.y, work.y + work.height - size)),
      width: size,
      height: size,
    });
  };
  const sync = () => {
    if (disposed || options.main.isDestroyed()) return;
    const visibility = presenceVisibility({
      ...state,
      glowEnabled: settings?.tessScreenControlGlowEnabled ?? true,
      orbEnabled: settings?.tessBackgroundOrbEnabled ?? true,
      mainFocused: options.main.isFocused(),
      mainVisible: options.main.isVisible(),
      mainMinimized: options.main.isMinimized(),
    });
    if (state.realScreenActive && !shortcutRegistered) {
      shortcutRegistered = globalShortcut.register(PRESENCE_STOP_SHORTCUT, () =>
        sendAction("stop-all"),
      );
      if (!shortcutRegistered) options.onShortcutUnavailable?.();
    } else if (!state.realScreenActive && shortcutRegistered) {
      globalShortcut.unregister(PRESENCE_STOP_SHORTCUT);
      shortcutRegistered = false;
    }
    const showGlow = visibility.glow || previewToken !== undefined;
    const displays = screen.getAllDisplays();
    for (const [id, window] of glows) {
      if (!showGlow || !displays.some((display) => display.id === id)) {
        glows.delete(id);
        destroyGlow(window);
      }
    }
    if (showGlow)
      for (const display of displays) {
        let window = glows.get(display.id);
        if (!window) {
          window = create("glow", display.bounds);
          glows.set(display.id, window);
        }
        window.setBounds(display.bounds);
        show(window, true);
      }
    if (visibility.orb && !orb) {
      const work = screen.getPrimaryDisplay().workArea;
      const size = settings?.tessBackgroundOrbSize === "medium" ? 112 : 72;
      orb = create(
        "orb",
        savedBounds ?? {
          x: work.x + work.width - size - 24,
          y: work.y + work.height - size - 24,
          width: size,
          height: size,
        },
      );
      placeOrb();
      const persist = () => {
        if (!orb || orb.isDestroyed()) return;
        savedBounds = orb.getBounds();
        options.persistBounds(savedBounds);
      };
      orb.on("moved", persist);
      orb.on("resized", persist);
    }
    if (orb) show(orb, visibility.orb);
  };
  const displaysChanged = () => {
    placeOrb();
    sync();
  };
  options.main.on("focus", sync);
  options.main.on("blur", sync);
  options.main.on("show", sync);
  options.main.on("hide", sync);
  options.main.on("minimize", sync);
  options.main.on("restore", sync);
  screen.on("display-added", displaysChanged);
  screen.on("display-removed", displaysChanged);
  screen.on("display-metrics-changed", displaysChanged);
  const dispose = () => {
    disposed = true;
    if (shortcutRegistered) globalShortcut.unregister(PRESENCE_STOP_SHORTCUT);
    options.main.removeListener("focus", sync);
    options.main.removeListener("blur", sync);
    options.main.removeListener("show", sync);
    options.main.removeListener("hide", sync);
    options.main.removeListener("minimize", sync);
    options.main.removeListener("restore", sync);
    screen.removeListener("display-added", displaysChanged);
    screen.removeListener("display-removed", displaysChanged);
    screen.removeListener("display-metrics-changed", displaysChanged);
    for (const window of glows.values()) {
      stopOpacityFade(window);
      if (!window.isDestroyed()) window.destroy();
    }
    if (orb && !orb.isDestroyed()) orb.destroy();
    if (current === api) current = undefined;
  };
  const api = {
    previewGlow: () => {
      const token = {};
      previewToken = token;
      sync();
      return () => {
        if (previewToken === token) {
          previewToken = undefined;
          sync();
        }
      };
    },
    dispose,
    sendAction,
    getState: () => state,
    setState: (next: DesktopPresenceState) => {
      state = next;
      sync();
    },
    configure: (next: ClientSettings) => {
      const sizeChanged = settings?.tessBackgroundOrbSize !== next.tessBackgroundOrbSize;
      settings = next;
      if (sizeChanged && orb) {
        const size = next.tessBackgroundOrbSize === "small" ? 72 : 112;
        orb.setSize(size, size);
        placeOrb();
      }
      sync();
    },
    resizeOrb: (size: number) => {
      if (orb) {
        const value = orbSize(size);
        orb.setSize(value, value);
        placeOrb();
        savedBounds = orb.getBounds();
        options.persistBounds(savedBounds);
      }
    },
    setGlowInteractive: (interactive: boolean) => {
      for (const window of glows.values()) {
        if (!window.isDestroyed()) window.setIgnoreMouseEvents(!interactive, { forward: true });
      }
    },
  };
  options.main.once("closed", dispose);
  options.main.webContents.on("did-start-loading", () => {
    state = initialState;
    sync();
  });
  options.main.webContents.on("render-process-gone", () => {
    state = initialState;
    sync();
  });
  current = api;
  return api;
}
